//! Orchestration autonome de graphes orientés acycliques (DAG) de missions Bridget.
//!
//! Permet à un chef d'orchestre de déclarer un enchaînement (`A -> B + C -> D`) en un seul
//! appel (`bridget_delegate_graph`) puis de s'endormir sans ronde de garde périodique :
//! le daemon suit l'état durable de chaque étape, déclenche automatiquement les étapes
//! suivantes en parallèle dès que leurs dépendances sont terminées, propage les échecs selon
//! `on_failure`, et réveille le parent une seule fois avec le bilan consolidé.

mod map_hint;

use super::*;
use crate::convergence_metrics::ConvergenceMetricRawRow;
use crate::delegation::{
    NativeGraphBlackboardEntry, NativeGraphBudgetUsage, NativeGraphConvergenceIteration,
    NativeGraphConvergenceState, NativeGraphEscalationCandidate, NativeGraphHandoffReceipt,
    NativeGraphJoinedPlacement, NativeGraphMapItemRecord, NativeGraphMapState,
    NativeGraphMapWorkerSlot, NativeGraphRecord, NativeGraphStepRecord,
};
use bridget_transport::protocol::{
    AutoDelegateV2, ConvergenceMetricsPolicyUpdate, DelegateGraphRequest, GraphBudget,
    GraphConvergenceEscalation, GraphDeterministicGate, GraphFailurePolicy, GraphMapSpec,
    GraphModelTier, GraphNotifyPolicy, GraphSpecialistHandoff, GraphStepCondition,
    MAX_CONVERGENCE_ITERATIONS, MAX_ESCALATION_CANDIDATES, MAX_ESCALATION_CANDIDATES_WITHOUT_GATE,
    MAX_ESCALATION_EXTRA_ITERATIONS, MAX_GRAPH_BUDGET_DURATION_SECS,
    MAX_GRAPH_BUDGET_FRONTIER_ROUNDS, MAX_GRAPH_BUDGET_ROUNDS, MAX_GRAPH_MAP_CONCURRENCY,
    MAX_GRAPH_MAP_ITEM_BYTES, MAX_GRAPH_MAP_ITEMS, MAX_TOTAL_CONVERGENCE_ITERATIONS,
    MIN_CONVERGENCE_ITERATIONS, MIN_ESCALATION_EXTRA_ITERATIONS, MIN_GRAPH_BUDGET_DURATION_SECS,
    MIN_GRAPH_MAP_ITEMS, NativeDelegationRequest, ProviderPermissions, SpawnPosture,
    WorkspaceRequest,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

pub(super) const MAX_GRAPH_STEPS: usize = 16;
const MAX_STEP_ID_LEN: usize = 64;
/// Résultat d'une étape transmis aux étapes qui en dépendent (consigne bornée à 64 Kio).
const MAX_DEP_EXCERPT_CHARS: usize = 6000;
/// Extrait affiché dans la vue du graphe : court, pour borner bridget_graph_status.
const STATUS_EXCERPT_CHARS: usize = 1200;
const MAX_TASK_BYTES: usize = 65_536;
const CONVERGENCE_KEEP_ALIVE_SECS: u64 = 900;
const MAX_KEEP_ALIVE_SECS: u64 = 7200;
const MAX_BLACKBOARD_KEYS: usize = 32;
const MAX_BLACKBOARD_KEY_LEN: usize = 64;
const MAX_BLACKBOARD_VALUE_BYTES: usize = 4096;
const MAX_BLACKBOARD_READS_PER_STEP: usize = 16;
const MAX_BLACKBOARD_WRITES_PER_STEP: usize = 8;

/// Issues d'échec autorisées dans `when_outcomes` (jamais `"cancelled"` : une annulation humaine
/// ne déclenche jamais une branche de repli automatique).
pub(crate) const ALLOWED_WHEN_OUTCOMES: &[&str] = &[
    "failed",
    "stagnated",
    "max_iterations_reached",
    "escalated",
    "gate_unavailable",
    "verdict_unparseable",
    "budget_exhausted",
];

fn valid_step_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_STEP_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn step_is_terminal(state: &str) -> bool {
    matches!(
        state,
        "completed"
            | "failed"
            | "cancelled"
            | "skipped_dependency_failed"
            | "skipped_condition_not_met"
    )
}

/// Issue normalisée d'une dépendance en échec pour l'évaluation des branches de repli.
/// Renvoie `None` pour `completed`, `cancelled` (annulation humaine) et les états sautés.
fn step_dependency_failure_outcome(dep: &NativeGraphStepRecord) -> Option<&str> {
    if dep.state != "failed" {
        return None;
    }
    if let Some(outcome) = dep
        .convergence_state
        .as_ref()
        .and_then(|cs| cs.outcome.as_deref())
    {
        return Some(outcome);
    }
    if dep
        .error
        .as_deref()
        .is_some_and(|e| e.starts_with("budget_exhausted"))
    {
        return Some("budget_exhausted");
    }
    Some("failed")
}

fn valid_blackboard_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= MAX_BLACKBOARD_KEY_LEN
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn validate_graph_budget(budget: &GraphBudget) -> Result<(), (String, String)> {
    if let Some(total) = budget.max_total_rounds
        && !(1..=MAX_GRAPH_BUDGET_ROUNDS).contains(&total)
    {
        return Err((
            "graph_invalid".into(),
            format!(
                "budget.max_total_rounds doit être compris entre 1 et {MAX_GRAPH_BUDGET_ROUNDS}."
            ),
        ));
    }
    if let Some(frontier) = budget.max_frontier_rounds
        && frontier > MAX_GRAPH_BUDGET_FRONTIER_ROUNDS
    {
        return Err((
            "graph_invalid".into(),
            format!(
                "budget.max_frontier_rounds doit être compris entre 0 et {MAX_GRAPH_BUDGET_FRONTIER_ROUNDS}."
            ),
        ));
    }
    if let Some(secs) = budget.max_duration_secs
        && !(MIN_GRAPH_BUDGET_DURATION_SECS..=MAX_GRAPH_BUDGET_DURATION_SECS).contains(&secs)
    {
        return Err((
            "graph_invalid".into(),
            format!(
                "budget.max_duration_secs doit être compris entre {MIN_GRAPH_BUDGET_DURATION_SECS} et {MAX_GRAPH_BUDGET_DURATION_SECS}."
            ),
        ));
    }
    if let (Some(total), Some(frontier)) = (budget.max_total_rounds, budget.max_frontier_rounds)
        && frontier > total
    {
        return Err((
            "graph_invalid".into(),
            format!(
                "budget.max_frontier_rounds ({frontier}) ne peut pas dépasser budget.max_total_rounds ({total})."
            ),
        ));
    }
    Ok(())
}

fn validate_step_delegation_static(
    step_id: &str,
    label: &str,
    delegation: &AutoDelegateV2,
    allow_inherited_commit: bool,
) -> Result<(), (String, String)> {
    if delegation.agent_type.is_some() {
        return Err((
            "graph_invalid".into(),
            format!(
                "étape '{step_id}' : {label}.agent_type n'est pas supporté en délégation automatique ; utilisez {label}.engine."
            ),
        ));
    }
    let cwd_path = std::path::Path::new(delegation.cwd.trim());
    if !cwd_path.is_absolute()
        || cwd_path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err((
            "graph_invalid".into(),
            format!("étape '{step_id}' : {label}.cwd doit être un chemin absolu sans '..'."),
        ));
    }
    if let Some(sha) = delegation.expected_base_commit.as_deref()
        && !is_valid_git_sha40(sha)
    {
        return Err((
            "graph_invalid".into(),
            format!(
                "étape '{step_id}' : {label}.expected_base_commit exige un SHA complet de 40 caractères hexadécimaux."
            ),
        ));
    }
    if matches!(delegation.workspace, Some(WorkspaceRequest::CommitView {}))
        && delegation.posture != Some(SpawnPosture::Discovery)
    {
        return Err((
            "graph_invalid".into(),
            format!(
                "étape '{step_id}' : {label}.workspace='commit_view' exige {label}.posture='discovery'."
            ),
        ));
    }
    if !allow_inherited_commit
        && matches!(
            delegation.workspace,
            Some(WorkspaceRequest::Worktree { .. } | WorkspaceRequest::CommitView {})
        )
        && delegation.expected_base_commit.is_none()
    {
        return Err((
            "graph_invalid".into(),
            format!(
                "étape '{step_id}' : {label}.expected_base_commit (SHA Git de 40 hex) ou base_from_step='<step_id_amont>' est obligatoire avec workspace='worktree' ou 'commit_view' (évite un échec tardif après les étapes amont)."
            ),
        ));
    }
    Ok(())
}

/// Valide la structure DAG (1..=16 étapes, `step_id` uniques, dépendances existantes,
/// absence de cycles via tri topologique de Kahn, portes déterministes, escalade, branches de repli)
/// et renvoie l'ordre topologique déterministe.
pub(crate) fn validate_and_order_graph(
    request: &DelegateGraphRequest,
) -> Result<Vec<String>, (String, String)> {
    if request.request_id.trim().is_empty() || request.request_id.len() > 128 {
        return Err((
            "graph_invalid".into(),
            "request_id doit contenir entre 1 et 128 caractères.".into(),
        ));
    }
    if request.steps.is_empty() || request.steps.len() > MAX_GRAPH_STEPS {
        return Err((
            "graph_invalid".into(),
            format!("steps doit contenir entre 1 et {MAX_GRAPH_STEPS} étapes."),
        ));
    }

    if let Some(budget) = &request.budget {
        validate_graph_budget(budget)?;
    }

    let has_fallback_branch = request
        .steps
        .iter()
        .any(|s| s.when != GraphStepCondition::AllSucceeded);
    if has_fallback_branch && request.on_failure == GraphFailurePolicy::CancelGraph {
        return Err((
            "graph_invalid".into(),
            "on_failure='cancel_graph' est incompatible avec une étape conditionnelle (when != 'all_succeeded') : utilisez on_failure='stop_dependents' pour permettre aux branches de repli de s'exécuter.".into(),
        ));
    }

    let mut seen = BTreeSet::new();
    for step in &request.steps {
        if !valid_step_id(&step.step_id) {
            return Err((
                "graph_invalid".into(),
                format!(
                    "step_id invalide '{}' : 1 à {MAX_STEP_ID_LEN} caractères [A-Za-z0-9_.-].",
                    step.step_id
                ),
            ));
        }
        if !seen.insert(step.step_id.as_str()) {
            return Err((
                "graph_invalid".into(),
                format!("step_id dupliqué dans le graphe : '{}'.", step.step_id),
            ));
        }
        if step.delegation.task.trim().is_empty() || step.delegation.task.len() > MAX_TASK_BYTES {
            return Err((
                "graph_invalid".into(),
                format!(
                    "étape '{}' : la consigne task est vide ou dépasse {MAX_TASK_BYTES} octets.",
                    step.step_id
                ),
            ));
        }
        if step.delegation.cwd.trim().is_empty() {
            return Err((
                "graph_invalid".into(),
                format!("étape '{}' : cwd est obligatoire.", step.step_id),
            ));
        }
        validate_step_delegation_static(
            &step.step_id,
            "delegation",
            &step.delegation,
            step.base_from_step.is_some() || !step.merge_from_steps.is_empty(),
        )?;
        if let Some(ref pin) = step.pin {
            pin.validate().map_err(|msg| {
                (
                    "graph_invalid".into(),
                    format!("étape '{}' : pin invalide ({msg}).", step.step_id),
                )
            })?;
        }
        for pat in &step.owned_paths {
            crate::pre_verify_guards::validate_safe_glob(pat).map_err(|msg| {
                (
                    "graph_invalid".into(),
                    format!("étape '{}' : owned_paths invalide ({msg}).", step.step_id),
                )
            })?;
        }
        if step.base_from_step.is_some() && !step.merge_from_steps.is_empty() {
            return Err((
                "graph_invalid".into(),
                format!(
                    "étape '{}' : base_from_step et merge_from_steps sont mutuellement exclusifs.",
                    step.step_id
                ),
            ));
        }
        if step.git_join_only && step.merge_from_steps.is_empty() {
            return Err((
                "graph_invalid".into(),
                format!(
                    "étape '{}' : git_join_only=true exige au moins une étape dans merge_from_steps.",
                    step.step_id
                ),
            ));
        }
        if !step.merge_from_steps.is_empty() {
            if step.when != GraphStepCondition::AllSucceeded {
                return Err((
                    "graph_invalid".into(),
                    format!(
                        "étape '{}' : merge_from_steps exige when='all_succeeded'.",
                        step.step_id
                    ),
                ));
            }
            if step.map.is_some() {
                return Err((
                    "graph_invalid".into(),
                    format!(
                        "étape '{}' : merge_from_steps n'est pas cumulable avec map sur la même étape.",
                        step.step_id
                    ),
                ));
            }
            for src_id in &step.merge_from_steps {
                if !valid_step_id(src_id) || !step.depends_on.iter().any(|d| d == src_id) {
                    return Err((
                        "graph_invalid".into(),
                        format!(
                            "étape '{}' : chaque entrée de merge_from_steps ('{src_id}') doit figurer dans depends_on.",
                            step.step_id
                        ),
                    ));
                }
            }
        }
        if let Some(parent_id) = step.base_from_step.as_deref() {
            if request
                .steps
                .iter()
                .any(|p| p.step_id == parent_id && p.map.is_some())
            {
                return Err((
                    "graph_invalid".into(),
                    format!(
                        "Pour réunir les résultats de la map '{parent_id}', utilisez depends_on et merge_from_steps dans '{}'. base_from_step attend un seul commit.",
                        step.step_id
                    ),
                ));
            }
            if !valid_step_id(parent_id) {
                return Err((
                    "graph_invalid".into(),
                    format!(
                        "étape '{}' : base_from_step invalide '{}'.",
                        step.step_id, parent_id
                    ),
                ));
            }
            if !step.depends_on.iter().any(|d| d == parent_id) {
                return Err((
                    "graph_invalid".into(),
                    format!(
                        "étape '{}' : base_from_step='{}' doit figurer dans depends_on.",
                        step.step_id, parent_id
                    ),
                ));
            }
            if step.when != GraphStepCondition::AllSucceeded {
                return Err((
                    "graph_invalid".into(),
                    format!(
                        "étape '{}' : base_from_step exige when='all_succeeded' (impossible d'hériter d'un commit d'une étape en échec).",
                        step.step_id
                    ),
                ));
            }
            if !matches!(
                step.delegation.workspace,
                Some(WorkspaceRequest::Worktree { .. } | WorkspaceRequest::CommitView {})
            ) {
                return Err((
                    "graph_invalid".into(),
                    format!(
                        "étape '{}' : base_from_step exige workspace.strategy='worktree' ou 'commit_view'.",
                        step.step_id
                    ),
                ));
            }
            if step.map.is_some() {
                return Err((
                    "graph_invalid".into(),
                    format!(
                        "étape '{}' : base_from_step n'est pas cumulable avec map.",
                        step.step_id
                    ),
                ));
            }
        }
        if step.blackboard_reads.len() > MAX_BLACKBOARD_READS_PER_STEP {
            return Err((
                "graph_invalid".into(),
                format!(
                    "étape '{}' : blackboard_reads accepte au plus {MAX_BLACKBOARD_READS_PER_STEP} clés.",
                    step.step_id
                ),
            ));
        }
        for key in &step.blackboard_reads {
            if !valid_blackboard_key(key) {
                return Err((
                    "graph_invalid".into(),
                    format!(
                        "étape '{}' : clé blackboard_reads invalide '{key}'.",
                        step.step_id
                    ),
                ));
            }
        }
        if step.blackboard_writes.len() > MAX_BLACKBOARD_WRITES_PER_STEP {
            return Err((
                "graph_invalid".into(),
                format!(
                    "étape '{}' : blackboard_writes accepte au plus {MAX_BLACKBOARD_WRITES_PER_STEP} clés.",
                    step.step_id
                ),
            ));
        }
        for key in &step.blackboard_writes {
            if !valid_blackboard_key(key) {
                return Err((
                    "graph_invalid".into(),
                    format!(
                        "étape '{}' : clé blackboard_writes invalide '{key}'.",
                        step.step_id
                    ),
                ));
            }
        }
        match step.when {
            GraphStepCondition::AllSucceeded => {
                if !step.when_outcomes.is_empty() {
                    return Err((
                        "graph_invalid".into(),
                        format!(
                            "étape '{}' : when_outcomes ne peut être renseigné qu'avec when='on_outcome'.",
                            step.step_id
                        ),
                    ));
                }
            }
            GraphStepCondition::AnyFailed => {
                if step.depends_on.is_empty() {
                    return Err((
                        "graph_invalid".into(),
                        format!(
                            "étape '{}' : when='any_failed' exige au moins une dépendance dans depends_on.",
                            step.step_id
                        ),
                    ));
                }
                if !step.when_outcomes.is_empty() {
                    return Err((
                        "graph_invalid".into(),
                        format!(
                            "étape '{}' : when_outcomes ne peut être renseigné qu'avec when='on_outcome'.",
                            step.step_id
                        ),
                    ));
                }
            }
            GraphStepCondition::OnOutcome => {
                if step.depends_on.is_empty() {
                    return Err((
                        "graph_invalid".into(),
                        format!(
                            "étape '{}' : when='on_outcome' exige au moins une dépendance dans depends_on.",
                            step.step_id
                        ),
                    ));
                }
                if step.when_outcomes.is_empty() || step.when_outcomes.len() > 8 {
                    return Err((
                        "graph_invalid".into(),
                        format!(
                            "étape '{}' : when='on_outcome' exige 1 à 8 issues dans when_outcomes.",
                            step.step_id
                        ),
                    ));
                }
                for outcome in &step.when_outcomes {
                    if !ALLOWED_WHEN_OUTCOMES.contains(&outcome.as_str()) {
                        return Err((
                            "graph_invalid".into(),
                            format!(
                                "étape '{}' : when_outcomes contient une issue invalide '{}' (autorisées : {}).",
                                step.step_id,
                                outcome,
                                ALLOWED_WHEN_OUTCOMES.join(", ")
                            ),
                        ));
                    }
                }
            }
        }
        if step.map.is_some() && step.convergence.is_some() {
            return Err((
                "graph_invalid".into(),
                format!(
                    "étape '{}' : map et convergence sont mutuellement exclusifs sur une même étape. Placez map sur l'étape amont (workspace='worktree') puis ajoutez une étape aval avec depends_on: ['{}'], merge_from_steps: ['{}'], git_join_only: true et convergence (gate + verify).",
                    step.step_id, step.step_id, step.step_id
                ),
            ));
        }
        if let Some(map) = &step.map {
            if !(MIN_GRAPH_MAP_ITEMS..=MAX_GRAPH_MAP_ITEMS).contains(&map.items.len()) {
                return Err((
                    "graph_invalid".into(),
                    format!(
                        "étape '{}' : map.items doit contenir entre {MIN_GRAPH_MAP_ITEMS} et {MAX_GRAPH_MAP_ITEMS} éléments.",
                        step.step_id
                    ),
                ));
            }
            for (item_idx, item) in map.items.iter().enumerate() {
                if item.trim().is_empty() || item.len() > MAX_GRAPH_MAP_ITEM_BYTES {
                    return Err((
                        "graph_invalid".into(),
                        format!(
                            "étape '{}' : map.items[{item_idx}] doit contenir entre 1 et {MAX_GRAPH_MAP_ITEM_BYTES} octets.",
                            step.step_id
                        ),
                    ));
                }
            }
            if !(1..=MAX_GRAPH_MAP_CONCURRENCY).contains(&map.max_concurrency) {
                return Err((
                    "graph_invalid".into(),
                    format!(
                        "étape '{}' : map.max_concurrency doit être compris entre 1 et {MAX_GRAPH_MAP_CONCURRENCY}.",
                        step.step_id
                    ),
                ));
            }
            if map.max_concurrency > 1
                && step.delegation.posture != Some(SpawnPosture::Discovery)
                && matches!(step.delegation.workspace, Some(WorkspaceRequest::Shared {}))
            {
                return Err((
                    "graph_invalid".into(),
                    format!(
                        "étape '{}' : map avec max_concurrency > 1 en écriture est interdit avec workspace='shared' (risque de collision concurrente). Utilisez workspace='worktree', posture='discovery' ou max_concurrency=1.",
                        step.step_id
                    ),
                ));
            }
        }
        if let Some(conv) = &step.convergence {
            if !(MIN_CONVERGENCE_ITERATIONS..=MAX_CONVERGENCE_ITERATIONS)
                .contains(&conv.max_iterations)
            {
                return Err((
                    "graph_invalid".into(),
                    format!(
                        "étape '{}' : convergence.max_iterations doit être compris entre {} et {}.",
                        step.step_id, MIN_CONVERGENCE_ITERATIONS, MAX_CONVERGENCE_ITERATIONS
                    ),
                ));
            }
            if conv.verify.task.trim().is_empty() || conv.verify.task.len() > MAX_TASK_BYTES {
                return Err((
                    "graph_invalid".into(),
                    format!(
                        "étape '{}' : convergence.verify.task est vide ou dépasse {MAX_TASK_BYTES} octets.",
                        step.step_id
                    ),
                ));
            }
            if conv.verify.cwd.trim().is_empty() {
                return Err((
                    "graph_invalid".into(),
                    format!(
                        "étape '{}' : convergence.verify.cwd est obligatoire.",
                        step.step_id
                    ),
                ));
            }
            validate_step_delegation_static(
                &step.step_id,
                "convergence.verify",
                &conv.verify,
                true,
            )?;
            if let Some(gate) = &conv.gate {
                crate::deterministic_gate::validate_gate_spec(gate).map_err(|msg| {
                    (
                        "graph_invalid".into(),
                        format!(
                            "étape '{}' : convergence.gate invalide : {msg}",
                            step.step_id
                        ),
                    )
                })?;
                if step.delegation.posture == Some(SpawnPosture::Discovery) {
                    return Err((
                        "graph_invalid".into(),
                        format!(
                            "étape '{}' : convergence.gate exige une étape productrice en posture 'development' (interdit en 'discovery').",
                            step.step_id
                        ),
                    ));
                }
            }
            if let Some(esc) = &conv.escalation {
                validate_escalation_spec(
                    &step.step_id,
                    conv.max_iterations,
                    conv.stop_on_stagnation,
                    conv.gate.is_some(),
                    esc,
                )?;
                if esc.candidates > 1
                    && step.delegation.posture != Some(SpawnPosture::Discovery)
                    && matches!(step.delegation.workspace, Some(WorkspaceRequest::Shared {}))
                {
                    return Err((
                        "graph_invalid".into(),
                        format!(
                            "étape '{}' : convergence.escalation.candidates={} exige une isolation par worktree (interdit avec workspace='shared' hors posture 'discovery').",
                            step.step_id, esc.candidates
                        ),
                    ));
                }
            }
        }
    }

    let mut indegree: BTreeMap<&str, usize> = BTreeMap::new();
    let mut dependents: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for step in &request.steps {
        indegree.insert(step.step_id.as_str(), 0);
        dependents.insert(step.step_id.as_str(), Vec::new());
    }
    for step in &request.steps {
        let mut step_deps = BTreeSet::new();
        for dep in &step.depends_on {
            if dep == &step.step_id {
                return Err((
                    "graph_cycle_detected".into(),
                    format!("auto-dépendance interdite sur l'étape '{}'.", step.step_id),
                ));
            }
            if !seen.contains(dep.as_str()) {
                return Err((
                    "graph_invalid".into(),
                    format!(
                        "étape '{}' dépend d'une étape inconnue '{}'.",
                        step.step_id, dep
                    ),
                ));
            }
            if step_deps.insert(dep.as_str()) {
                *indegree.get_mut(step.step_id.as_str()).unwrap() += 1;
                dependents
                    .get_mut(dep.as_str())
                    .unwrap()
                    .push(step.step_id.as_str());
            }
        }
    }

    let mut ready: VecDeque<&str> = indegree
        .iter()
        .filter_map(|(&id, &deg)| (deg == 0).then_some(id))
        .collect();
    let mut order = Vec::with_capacity(request.steps.len());
    while let Some(node) = ready.pop_front() {
        order.push(node.to_string());
        if let Some(children) = dependents.get(node) {
            for &child in children {
                let deg = indegree.get_mut(child).unwrap();
                *deg -= 1;
                if *deg == 0 {
                    ready.push_back(child);
                }
            }
        }
    }

    if order.len() != request.steps.len() {
        let cyclic: Vec<&str> = indegree
            .into_iter()
            .filter_map(|(id, deg)| (deg > 0).then_some(id))
            .collect();
        return Err((
            "graph_cycle_detected".into(),
            format!(
                "Cycle détecté dans le graphe sur les étapes : {}.",
                cyclic.join(", ")
            ),
        ));
    }

    if let Some(ref land) = request.on_approve_land {
        let tb = land.target_branch.trim();
        if tb.is_empty()
            || tb.contains("..")
            || tb.starts_with('-')
            || tb.chars().any(char::is_control)
        {
            return Err((
                "graph_invalid".into(),
                "on_approve_land.target_branch invalide.".into(),
            ));
        }
    }

    // Spec 326 : refuser a 0 jeton deux branches reellement paralleles (aucun lien d'ancetre)
    // sur le meme cwd dont les `owned_paths` se recouvrent manifestement.
    let step_by_id: BTreeMap<&str, &bridget_transport::protocol::DelegateGraphStep> = request
        .steps
        .iter()
        .map(|s| (s.step_id.as_str(), s))
        .collect();
    let mut ancestors: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for sid in &order {
        let mut anc = BTreeSet::new();
        if let Some(st_def) = step_by_id.get(sid.as_str()) {
            for dep in &st_def.depends_on {
                anc.insert(dep.as_str());
                if let Some(dep_anc) = ancestors.get(dep.as_str()) {
                    anc.extend(dep_anc.iter().copied());
                }
            }
        }
        ancestors.insert(sid.as_str(), anc);
    }
    for i in 0..request.steps.len() {
        for j in (i + 1)..request.steps.len() {
            let a = &request.steps[i];
            let b = &request.steps[j];
            if a.owned_paths.is_empty() || b.owned_paths.is_empty() {
                continue;
            }
            if a.delegation.cwd.trim() != b.delegation.cwd.trim() {
                continue;
            }
            let a_dep_b = ancestors
                .get(a.step_id.as_str())
                .is_some_and(|s| s.contains(b.step_id.as_str()));
            let b_dep_a = ancestors
                .get(b.step_id.as_str())
                .is_some_and(|s| s.contains(a.step_id.as_str()));
            if !a_dep_b
                && !b_dep_a
                && let Some((pat_a, pat_b)) =
                    crate::pre_verify_guards::owned_paths_obviously_overlap(
                        &a.owned_paths,
                        &b.owned_paths,
                    )
            {
                return Err((
                    "graph_owned_paths_overlap".into(),
                    format!(
                        "les étapes parallèles '{}' et '{}' déclarent un périmètre owned_paths en conflit ('{pat_a}' <-> '{pat_b}') : séparez leurs chemins ou ajoutez une dépendance depends_on.",
                        a.step_id, b.step_id
                    ),
                ));
            }
        }
    }

    Ok(order)
}

pub(crate) fn validate_escalation_spec(
    step_id: &str,
    base_max_iterations: u8,
    stop_on_stagnation: bool,
    has_gate: bool,
    esc: &GraphConvergenceEscalation,
) -> Result<(), (String, String)> {
    if !(1..=MAX_ESCALATION_CANDIDATES).contains(&esc.candidates) {
        return Err((
            "graph_invalid".into(),
            format!(
                "étape '{step_id}' : convergence.escalation.candidates doit être compris entre 1 et {MAX_ESCALATION_CANDIDATES}."
            ),
        ));
    }
    if !has_gate && esc.candidates > MAX_ESCALATION_CANDIDATES_WITHOUT_GATE {
        return Err((
            "graph_invalid".into(),
            format!(
                "étape '{step_id}' : convergence.escalation.candidates={} exige une porte déterministe convergence.gate (plafonné à {MAX_ESCALATION_CANDIDATES_WITHOUT_GATE} sans porte).",
                esc.candidates
            ),
        ));
    }
    let has_override = esc.engine.as_deref().is_some_and(|s| !s.trim().is_empty())
        || esc.model.as_deref().is_some_and(|s| !s.trim().is_empty())
        || esc.effort.as_deref().is_some_and(|s| !s.trim().is_empty())
        || esc
            .machine_id
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
        || esc.candidates > 1;
    if !has_override {
        return Err((
            "graph_invalid".into(),
            format!(
                "étape '{step_id}' : convergence.escalation exige au moins une surcharge (engine, model, effort, machine_id ou candidates >= 2 ; candidates=1 seul ne suffit pas)."
            ),
        ));
    }
    if !(MIN_ESCALATION_EXTRA_ITERATIONS..=MAX_ESCALATION_EXTRA_ITERATIONS)
        .contains(&esc.extra_iterations)
    {
        return Err((
            "graph_invalid".into(),
            format!(
                "étape '{step_id}' : convergence.escalation.extra_iterations doit être compris entre {MIN_ESCALATION_EXTRA_ITERATIONS} et {MAX_ESCALATION_EXTRA_ITERATIONS}."
            ),
        ));
    }
    if base_max_iterations.saturating_add(esc.extra_iterations) > MAX_TOTAL_CONVERGENCE_ITERATIONS {
        return Err((
            "graph_invalid".into(),
            format!(
                "étape '{step_id}' : max_iterations ({base_max_iterations}) + extra_iterations ({}) dépasse la borne totale de {MAX_TOTAL_CONVERGENCE_ITERATIONS}.",
                esc.extra_iterations
            ),
        ));
    }
    if !esc.on_stagnation && !esc.on_max_iterations {
        return Err((
            "graph_invalid".into(),
            format!(
                "étape '{step_id}' : convergence.escalation exige au moins un déclencheur (on_stagnation ou on_max_iterations)."
            ),
        ));
    }
    if !stop_on_stagnation && esc.on_stagnation {
        return Err((
            "graph_invalid".into(),
            format!(
                "étape '{step_id}' : convergence.escalation.on_stagnation=true est incompatible avec stop_on_stagnation=false."
            ),
        ));
    }
    Ok(())
}

/// Dérive la `request_id` déterministe d'une étape à partir de la clé du graphe si l'étape
/// n'en fournit pas ou reprend la clé brute.
pub(crate) fn step_request_id(graph_request_id: &str, step_id: &str, explicit: &str) -> String {
    let raw = if explicit.trim().is_empty() {
        format!("{graph_request_id}:{step_id}")
    } else {
        explicit.trim().to_string()
    };
    if raw.len() <= 128 {
        return raw;
    }
    let suffix = format!(":{step_id}");
    let prefix_len = 128usize.saturating_sub(suffix.len());
    let prefix: String = raw.chars().take(prefix_len).collect();
    format!("{prefix}{suffix}")
}

/// Clé déterministe et bornée (`<= 128` octets) pour chaque sous-tâche d'itération
/// (`produce` ou `verify`) d'une étape de convergence bornée, isolée par palier `tier` (`0` ou `1`).
pub(crate) fn convergence_step_request_id(
    graph_request_id: &str,
    step_id: &str,
    tier: u8,
    iteration: u8,
    role: &str,
) -> String {
    let tier_seg = if tier == 0 {
        String::new()
    } else {
        format!(":t{tier}")
    };
    let raw = format!("{graph_request_id}:{step_id}{tier_seg}:i{iteration}:{role}");
    if raw.len() <= 128 {
        return raw;
    }
    let digest = format!("{:x}", Sha256::digest(raw.as_bytes()));
    let suffix = format!("{tier_seg}:i{iteration}:{role}:{}", &digest[..12]);
    let prefix_len = 128usize.saturating_sub(suffix.len());
    let prefix: String = raw.chars().take(prefix_len).collect();
    format!("{prefix}{suffix}")
}

/// Clé déterministe et bornée (`<= 128` octets) pour chaque élément d'une étape Map-Reduce.
pub(crate) fn map_item_request_id(
    graph_request_id: &str,
    step_id: &str,
    item_index: usize,
    mode: &str,
) -> String {
    let raw = format!("{graph_request_id}:{step_id}:map:{item_index}:{mode}");
    if raw.len() <= 128 {
        return raw;
    }
    let digest = format!("{:x}", Sha256::digest(raw.as_bytes()));
    let suffix = format!(":map:{item_index}:{mode}:{}", &digest[..12]);
    let prefix_len = 128usize.saturating_sub(suffix.len());
    let prefix: String = raw.chars().take(prefix_len).collect();
    format!("{prefix}{suffix}")
}

/// Délais des reprises d'admission d'un élément de map après un refus passager.
const MAP_ITEM_ADMISSION_RETRY_DELAYS_SECS: &[i64] = &[30, 60, 120, 240, 300];

/// Refus d'admission passager d'un élément de map : `Some(true)` quand le refus clôt
/// l'admission (une clé neuve est requise), `Some(false)` quand la même clé reste
/// rejouable sans doublon. `None` : refus durable, l'élément échoue.
fn is_capacity_refusal(code: &str) -> bool {
    code == "task_limit"
}

fn map_item_transient_refusal(code: &str) -> Option<bool> {
    match code {
        _ if is_capacity_refusal(code) => Some(true),
        "project_preparation_source_busy"
        | "project_preparation_busy"
        | "origin_project_preparation_busy" => Some(false),
        _ => None,
    }
}

fn map_item_new_mode(key_generation: u32) -> String {
    if key_generation == 0 {
        "new".into()
    } else {
        format!("new-g{key_generation}")
    }
}

pub(crate) fn init_map_state(spec: &GraphMapSpec) -> NativeGraphMapState {
    let items = spec
        .items
        .iter()
        .enumerate()
        .map(|(index, item)| NativeGraphMapItemRecord {
            index,
            item: item.clone(),
            state: "pending".into(),
            worker_slot: None,
            task_id: None,
            expected_round: 1,
            reused_worker: false,
            result_excerpt: None,
            error: None,
            started_at: None,
            finished_at: None,
            admission_retries: 0,
            key_generation: 0,
            retry_after: None,
        })
        .collect();
    let worker_slots = (0..spec.max_concurrency)
        .map(|slot_id| NativeGraphMapWorkerSlot {
            slot_id,
            task_id: None,
            busy: false,
            rounds_completed: 0,
        })
        .collect();
    NativeGraphMapState {
        max_concurrency: spec.max_concurrency,
        reuse_workers: spec.reuse_workers,
        fail_fast: spec.fail_fast,
        items,
        worker_slots,
        reused_worker_hits: 0,
    }
}

/// Construit la consigne d'un élément Map-Reduce en gardant le préfixe stable en tête
/// pour une session neuve (`!is_continue`) ou en envoyant un delta court sur un worker chaud.
pub(crate) fn build_map_item_task(
    base_task: &str,
    item: &str,
    index: usize,
    total: usize,
    is_continue: bool,
) -> String {
    let ordinal = index.saturating_add(1);
    if is_continue {
        let body = format!(
            "## Élément suivant du lot Map-Reduce ({ordinal}/{total})\n\
Traite uniquement cet élément en appliquant exactement les mêmes règles et format de sortie que précédemment :\n\
{item}\n"
        );
        return if body.len() <= MAX_TASK_BYTES {
            body
        } else {
            let cut = body.floor_char_boundary(MAX_TASK_BYTES);
            body[..cut].to_string()
        };
    }
    let header = "## Consigne de lot Map-Reduce (préfixe stable)\n";
    let tail = format!(
        "\n\n## Élément assigné ({ordinal}/{total})\n\
Traite uniquement cet élément :\n\
{item}\n"
    );
    let body = format!("{header}{base_task}{tail}");
    if body.len() <= MAX_TASK_BYTES {
        body
    } else {
        // Préserver intégralement la ligne « Élément assigné » en pied : borner uniquement base_task en octets UTF-8.
        let budget = MAX_TASK_BYTES.saturating_sub(header.len() + tail.len() + 8);
        let cut = base_task.floor_char_boundary(budget.min(base_task.len()));
        format!("{header}{}\n...{tail}", &base_task[..cut])
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ParsedVerdict {
    Approve {
        reason: String,
    },
    Revise {
        reason: String,
        blocking_points: Vec<String>,
        fingerprint: String,
    },
    Escalate {
        reason: String,
    },
    Unparseable,
}

fn normalize_text_for_fingerprint(value: &str) -> String {
    value
        .split_whitespace()
        .map(str::to_lowercase)
        .collect::<Vec<_>>()
        .join(" ")
}

fn blocking_fingerprint(reason: &str, blocking_points: &[String]) -> String {
    let mut normalized: Vec<String> = blocking_points
        .iter()
        .map(|item| normalize_text_for_fingerprint(item))
        .filter(|item| !item.is_empty())
        .collect();
    normalized.sort();
    normalized.dedup();
    let payload = if normalized.is_empty() {
        normalize_text_for_fingerprint(reason)
    } else {
        normalized.join("\n")
    };
    format!("{:x}", Sha256::digest(payload.as_bytes()))
}

const MAX_VERIFIER_REASON_CHARS: usize = 1536;

fn truncate_reason_clean(raw: &str, max_chars: usize) -> String {
    let char_count = raw.chars().count();
    if char_count <= max_chars {
        return raw.to_string();
    }
    let keep = max_chars.saturating_sub(1);
    let prefix: String = raw.chars().take(keep).collect();
    let trimmed = match prefix.rfind(|c: char| c.is_whitespace() || matches!(c, '.' | ';' | ',')) {
        Some(idx) if idx > prefix.len() / 2 => prefix[..idx].trim_end(),
        _ => prefix.trim_end(),
    };
    format!("{trimmed}…")
}

fn try_parse_verdict_json(candidate: &str) -> Option<ParsedVerdict> {
    let value: Value = serde_json::from_str(candidate.trim()).ok()?;
    let obj = value.as_object()?;
    let verdict = obj.get("verdict").and_then(Value::as_str)?.trim();
    let raw_reason = obj
        .get("reason")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("motif non précisé");
    let reason = truncate_reason_clean(raw_reason, MAX_VERIFIER_REASON_CHARS);
    match verdict {
        "approve" => Some(ParsedVerdict::Approve { reason }),
        "escalate" => Some(ParsedVerdict::Escalate { reason }),
        "revise" => {
            let blocking_points: Vec<String> = obj
                .get("blocking_points")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .take(16)
                        .map(|s| s.chars().take(400).collect())
                        .collect()
                })
                .unwrap_or_default();
            let fingerprint = blocking_fingerprint(&reason, &blocking_points);
            Some(ParsedVerdict::Revise {
                reason,
                blocking_points,
                fingerprint,
            })
        }
        _ => None,
    }
}

/// Extrait en mode fail-closed le dernier objet JSON fermé contenant `"verdict"`
/// (`approve` | `revise` | `escalate`) depuis la sortie du vérificateur.
/// Tolère les blocs Markdown ```` ```json ```` entourant la ligne JSON finale.
/// Complexité O(L) sur la longueur de la sortie.
pub(crate) fn parse_convergence_verdict(text: &str) -> ParsedVerdict {
    // 1) Parcours des lignes depuis la fin : cas nominal (une ligne JSON autonome).
    for line in text.lines().rev() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("```") {
            continue;
        }
        if trimmed.starts_with('{')
            && trimmed.ends_with('}')
            && let Some(parsed) = try_parse_verdict_json(trimmed)
        {
            return parsed;
        }
    }
    // 2) Repli borné : dernier objet JSON multi-lignes entre `{` et `}` en fin de réponse.
    if let Some(end) = text.rfind('}') {
        let mut depth = 0usize;
        let mut in_string = false;
        let mut escaped = false;
        let bytes = text.as_bytes();
        // Parcourir dans l'ordre sur les 8 derniers Kio au plus pour rester O(1) mémoire.
        let window_start = text.floor_char_boundary(end.saturating_sub(8192));
        let mut starts: Vec<usize> = Vec::new();
        for (offset, ch) in text[window_start..=end].char_indices() {
            let idx = window_start + offset;
            if in_string {
                if escaped {
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == '"' {
                    in_string = false;
                }
                continue;
            }
            match ch {
                '"' => in_string = true,
                '{' => {
                    if depth == 0 {
                        starts.push(idx);
                    }
                    depth += 1;
                }
                '}' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0
                        && let Some(start) = starts.last().copied()
                        && idx == end
                        && bytes.get(start) == Some(&b'{')
                        && let Some(parsed) = try_parse_verdict_json(&text[start..=end])
                    {
                        return parsed;
                    }
                }
                _ => {}
            }
        }
    }
    ParsedVerdict::Unparseable
}

fn is_valid_git_sha40(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Extrait le SHA40 produit depuis un `factual_summary` (schéma réel `/git/head_commit`
/// ou champ plat `commit` pour rétrocompatibilité tests).
fn extract_commit_from_factual_summary(fs: &Value) -> Option<&str> {
    fs.pointer("/git/head_commit")
        .and_then(Value::as_str)
        .filter(|sha| is_valid_git_sha40(sha))
        .or_else(|| {
            fs.get("commit")
                .and_then(Value::as_str)
                .filter(|sha| is_valid_git_sha40(sha))
        })
}

/// Épingle automatiquement `workspace.base_ref = expected_base_commit` lorsqu'une étape
/// ou un vérificateur utilise `strategy = "worktree"` sans `base_ref` explicite.
/// Empêche `expected_base_commit_mismatch` lorsque `main` avance pendant l'exécution d'un graphe.
fn pin_worktree_base_ref(delegation: &mut AutoDelegateV2) {
    if let (Some(WorkspaceRequest::Worktree { base_ref, .. }), Some(sha)) = (
        &mut delegation.workspace,
        delegation.expected_base_commit.as_deref(),
    ) && base_ref.is_none()
        && is_valid_git_sha40(sha)
    {
        *base_ref = Some(sha.to_string());
    }
}

fn apply_commit_to_delegation(delegation: &mut AutoDelegateV2, commit: Option<&str>) {
    let Some(commit) = commit.filter(|sha| is_valid_git_sha40(sha)) else {
        pin_worktree_base_ref(delegation);
        return;
    };
    match &mut delegation.workspace {
        Some(WorkspaceRequest::CommitView {}) => {
            delegation.expected_base_commit = Some(commit.to_string());
        }
        Some(WorkspaceRequest::Worktree { base_ref, .. }) => {
            delegation.expected_base_commit = Some(commit.to_string());
            *base_ref = Some(commit.to_string());
        }
        _ => {
            if delegation.expected_base_commit.is_some() {
                delegation.expected_base_commit = Some(commit.to_string());
            }
        }
    }
}

/// Prépare la délégation d'un vérificateur de convergence à partir du commit
/// produit (ou de la base Git du producteur) :
/// 1. Si `verify_del.expected_base_commit` a été omis, hérite automatiquement du
///    commit produit (ou à défaut de la base Git du producteur) pour éviter un
///    échec tardif `expected_base_commit_required`.
/// 2. Si `verify_del.workspace` a été omis (`None`) sur une étape Git (commit
///    produit ou base Git déclarée) :
///    - en posture `discovery` (ou omise, normalisée en `discovery`), bascule sur
///      une vue `commit_view` isolée en lecture seule afin d'éviter toute contention
///      sur le workspace `shared` (`routing_candidate_unavailable`) ;
///    - en posture `development`, bascule sur un `worktree` isolé épinglé sur ce commit.
///
///    Un `workspace` explicitement fourni par l'appelant (`shared`, `worktree`,
///    `commit_view`) reste toujours respecté tel quel.
fn prepare_convergence_verify_delegation(
    step_delegation: &AutoDelegateV2,
    origin_base_commit: Option<&str>,
    producer_commit: Option<&str>,
    verify_del: &mut AutoDelegateV2,
) {
    let produced_sha = producer_commit.filter(|sha| is_valid_git_sha40(sha));
    let inherited_base = origin_base_commit
        .filter(|sha| is_valid_git_sha40(sha))
        .map(str::to_owned)
        .or_else(|| step_origin_base_commit(step_delegation));
    let target_sha = produced_sha
        .map(str::to_owned)
        .or_else(|| {
            verify_del
                .expected_base_commit
                .as_deref()
                .filter(|sha| is_valid_git_sha40(sha))
                .map(str::to_owned)
        })
        .or(inherited_base);

    if let Some(sha) = target_sha.as_deref() {
        if verify_del.expected_base_commit.is_none() {
            verify_del.expected_base_commit = Some(sha.to_string());
        }
        if verify_del.workspace.is_none() {
            match verify_del.posture {
                Some(SpawnPosture::Development) => {
                    verify_del.workspace = Some(WorkspaceRequest::Worktree {
                        base_ref: Some(sha.to_string()),
                        branch: None,
                    });
                }
                Some(SpawnPosture::Discovery) | None => {
                    verify_del.posture = Some(SpawnPosture::Discovery);
                    verify_del.workspace = Some(WorkspaceRequest::CommitView {});
                }
            }
        }
    }

    apply_commit_to_delegation(verify_del, produced_sha);
}

fn cancelled_task_error(
    store: &crate::delegation::DelegationStore,
    task_id: &str,
    default_code: &str,
) -> String {
    if store.has_human_cancel_receipt(task_id) {
        format!(
            "{default_code}_by_human_lineage: tâche annulée via `bridget lineage cancel` (bouton Stop / Esc du fil parent dans T3 Code ou annulation humaine explicite ; aucun appel `bridget_graph_cancel`). Les commits déjà produits sur le worktree restent conservés."
        )
    } else {
        default_code.to_string()
    }
}

fn effective_producer(step: &bridget_transport::protocol::DelegateGraphStep) -> AutoDelegateV2 {
    let mut delegation = step.delegation.clone();
    delegation.tier = delegation.tier.or(step.tier);
    if delegation.pin.is_none() {
        delegation.pin = step.pin.clone();
    }
    delegation
}

fn step_origin_base_commit(delegation: &AutoDelegateV2) -> Option<String> {
    delegation
        .expected_base_commit
        .as_deref()
        .filter(|sha| is_valid_git_sha40(sha))
        .or_else(|| match &delegation.workspace {
            Some(WorkspaceRequest::Worktree { base_ref, .. }) => {
                base_ref.as_deref().filter(|sha| is_valid_git_sha40(sha))
            }
            _ => None,
        })
        .map(str::to_owned)
}

/// Aligne la machine cible d'une délégation aval (`base_from_step`, `verify`,
/// reprise de convergence, `git_join`) sur la machine qui détient réellement le
/// commit produit amont.
///
/// - Si la délégation porte un `pin` souple (`strict == false`) vers une autre
///   machine, retire cette préférence machine (et vide `pin` s'il ne reste
///   aucun autre axe) pour éviter que `routing_admission_plan` ne redirige la
///   tâche vers un hôte qui n'a pas le commit produit.
/// - Si la délégation impose strictement une autre machine (`pin.strict == true`
///   ou `machine_id` explicite différent), refuse l'écrasement et retourne la
///   machine en conflit.
fn align_delegation_machine_to_producer(
    target_delegation: &mut AutoDelegateV2,
    producer_machine: &str,
) -> Result<(), String> {
    if let Some(ref mut pin) = target_delegation.pin
        && let Some(pinned_machine) = pin.machine_id.as_deref()
        && pinned_machine != producer_machine
    {
        if pin.strict {
            return Err(pinned_machine.to_string());
        }
        pin.machine_id = None;
        if pin.engine.is_none() && pin.model.is_none() {
            target_delegation.pin = None;
        }
    }
    if let Some(existing_machine) = target_delegation.machine_id.as_deref()
        && existing_machine != producer_machine
    {
        return Err(existing_machine.to_string());
    }
    target_delegation.machine_id = Some(producer_machine.to_string());
    Ok(())
}

/// Le vérificateur suit la machine imposée au producteur (le commit n'existe que là) :
/// vérifier avant tout lancement qu'il y aura un candidat déclaré sur cette machine.
pub(super) fn verify_machine_precheck(
    registry: &AgentRegistry,
    host: &str,
    step: &AutoDelegateV2,
    verify: &AutoDelegateV2,
) -> Result<(), String> {
    let Some((machine, probe)) = verify_request_on_producer_machine(registry, host, step, verify)
    else {
        return Ok(());
    };
    if super::native_delegation::preflight_auto_delegate_static(registry, host, &probe).is_ok() {
        return Ok(());
    }
    let engines = super::native_delegation::declared_engines_on_machine(registry, host, &machine);
    let available = if engines.is_empty() {
        "aucun moteur actif".to_string()
    } else {
        engines.join(", ")
    };
    Err(format!(
        "le producteur est imposé sur {machine}, et le vérificateur relit son commit sur la même machine. La demande du vérificateur (engine={}, model={}) n'a aucun candidat déclaré sur {machine}. Moteurs déclarés sur {machine} : {available}. Action : choisissez convergence.verify.engine et model parmi ceux de {machine}, ou laissez-les vides pour un choix automatique, puis soumettez de nouveau le graphe. Ce refus concerne ce graphe seulement ; rien n'a été lancé.",
        verify.engine.as_deref().unwrap_or("(auto)"),
        verify.model.as_deref().unwrap_or("(auto)"),
    ))
}

fn joined_verifier_probe(
    registry: &AgentRegistry,
    host: &str,
    origin: Option<&str>,
    step: &AutoDelegateV2,
    verify: &AutoDelegateV2,
) -> Option<AutoDelegateV2> {
    // Une cible imposée a déjà subi le contrôle statique. Elle peut disposer
    // du commit via la source du parent. Ne jamais lever sa contrainte.
    let mut probe = verify.clone();
    align_delegation_machine_to_producer(&mut probe, host).ok()?;
    // Sous le verrou de planification, consulter seulement le registre.
    // La preuve Git définitive est obtenue lors de la jonction hors verrou.
    registry
        .select_project_mapping(
            host,
            step.project_id.as_deref(),
            origin?,
            std::path::Path::new(&step.cwd),
        )
        .ok()?;
    Some(probe)
}

fn verify_join_precheck(
    registry: &AgentRegistry,
    host: &str,
    origin: Option<&str>,
    step: &AutoDelegateV2,
    verify: &AutoDelegateV2,
) -> Result<(), String> {
    let Some(probe) = joined_verifier_probe(registry, host, origin, step, verify) else {
        return Ok(());
    };
    super::native_delegation::preflight_auto_delegate_static(registry, host, &probe)
        .map_err(|(_, message)| format!(
            "Le vérificateur automatique suit la jonction Git sur {host}, même si les lots travaillent ailleurs. {message} Aucun lot de ce graphe n’a démarré."
        ))
}

/// Conseil ajouté à un refus d'admission du vérificateur de convergence.
fn verify_admission_failure_hint(
    code: &str,
    requested_machine: Option<&str>,
    aligned_machine: Option<&str>,
) -> String {
    if matches!(
        code,
        "expected_base_commit_mismatch" | "base_commit_not_found" | "workspace_base_unavailable"
    ) {
        return " Conseil : laissez verify.machine_id vide ou alignez-le sur la machine du producteur (avec strategy='commit_view') ; si une autre machine est exigée, poussez d'abord le commit du producteur dans le dépôt source.".to_string();
    }
    match (requested_machine, aligned_machine) {
        (None, Some(machine)) if code.starts_with("routing_candidate_unavailable") => format!(
            " Cause : vous n'avez pas demandé de machine pour verify ; Bridget a placé le vérificateur sur {machine}, la machine du producteur, parce que le commit à relire n'existe que là. La combinaison demandée pour verify (moteur, modèle) n'est pas déclarée sur {machine}. Action : pour la suite, choisissez convergence.verify.engine parmi les moteurs de {machine} (bridget_capabilities) ou laissez-le vide ; le commit du producteur reste conservé et peut être relu à part."
        ),
        _ => String::new(),
    }
}

/// Machine imposée strictement au producteur d'une étape : son commit vivra là.
fn strict_producer_machine(delegation: &AutoDelegateV2) -> Option<&str> {
    delegation.machine_id.as_deref().or_else(|| {
        delegation
            .pin
            .as_ref()
            .filter(|p| p.strict)
            .and_then(|p| p.machine_id.as_deref())
    })
}

/// Demande du vérificateur telle qu'elle sera admise quand le producteur aura
/// travaillé sur un worker distant imposé : elle suit la machine du producteur, où
/// vit le commit à relire (même règle que `align_delegation_machine_to_producer`).
/// `None` si le producteur n'a pas de machine distante imposée ou si le vérificateur
/// impose déjà strictement sa propre machine.
fn verify_request_on_producer_machine(
    registry: &AgentRegistry,
    host: &str,
    step: &AutoDelegateV2,
    verify: &AutoDelegateV2,
) -> Option<(String, AutoDelegateV2)> {
    let machine = strict_producer_machine(step)?;
    if !super::native_delegation::routing_machine_is_remote(registry, host, machine) {
        return None;
    }
    let mut probe = verify.clone();
    align_delegation_machine_to_producer(&mut probe, machine).ok()?;
    Some((machine.to_string(), probe))
}

/// Si la tâche productrice de cette étape de convergence a produit `commit` sur
/// un worker distant (`remote_placement.is_some()`), ce commit existe dans le
/// dépôt distant du worker et pas dans le dépôt source de l'hôte parent.
///
/// - Si `target_delegation.machine_id` n'est pas imposé (ou seulement suggéré
///   par un `pin` souple `strict: false`), aligne la machine sur celle du
///   producteur afin que le vérificateur/l'étape aval lise le commit là où il vit.
/// - Si `target_delegation.machine_id` correspond au producteur, retourne la
///   preuve interne permettant de valider le commit d'origine sur l'hôte parent
///   et le commit produit sur le worker, sans jamais affaiblir les droits parent.
/// - Si l'appelant a imposé strictement une autre machine, respecte sa
///   contrainte et renvoie `None`.
fn resolve_graph_producer_commit_source_with_origin(
    store: &crate::delegation::DelegationStore,
    graph_owner: &str,
    step_initial_delegation: &AutoDelegateV2,
    origin_base_override: Option<&str>,
    producer_task_id: Option<&str>,
    commit: Option<&str>,
    target_delegation: &mut AutoDelegateV2,
) -> Option<super::native_delegation::GraphProducerCommitSource> {
    let sha = commit.filter(|s| is_valid_git_sha40(s))?;
    let ptid = producer_task_id?;
    let task = store.get(ptid).ok().flatten()?;
    if task.owner != graph_owner {
        return None;
    }
    let placement = task.remote_placement.as_ref()?;
    let workspace = task.workspace.as_ref()?;
    let attested = workspace.head_commit.as_deref() == Some(sha)
        || workspace.branch_commit.as_deref() == Some(sha)
        || workspace.commits.iter().any(|c| c.sha == sha);
    if !attested {
        return None;
    }
    if align_delegation_machine_to_producer(target_delegation, &placement.machine_id).is_err() {
        return None;
    }
    let origin_base_commit = origin_base_override
        .filter(|s| is_valid_git_sha40(s))
        .map(str::to_owned)
        .or_else(|| step_origin_base_commit(step_initial_delegation))
        .or_else(|| {
            placement
                .base_commit
                .as_deref()
                .filter(|s| is_valid_git_sha40(s))
                .map(str::to_owned)
        });
    Some(super::native_delegation::GraphProducerCommitSource {
        machine_id: placement.machine_id.clone(),
        project_id: placement.project_id.clone(),
        origin_base_commit,
        produced_commit: sha.to_string(),
    })
}

/// Résout la source distante du dernier commit producteur d'une étape de
/// convergence, y compris après escalade vers un palier supérieur (moment où
/// `cs.producer_task_id` a été vidé et transféré dans `cs.prior_producer_task_ids`).
fn resolve_convergence_producer_commit_source(
    store: &crate::delegation::DelegationStore,
    graph_owner: &str,
    step_initial_delegation: &AutoDelegateV2,
    origin_base_override: Option<&str>,
    cs: &NativeGraphConvergenceState,
    commit_override: Option<&str>,
    target_delegation: &mut AutoDelegateV2,
) -> Option<super::native_delegation::GraphProducerCommitSource> {
    let commit = commit_override.or(cs.last_producer_commit.as_deref())?;
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    let candidates = cs
        .producer_task_id
        .as_deref()
        .into_iter()
        .chain(cs.prior_producer_task_ids.iter().rev().map(String::as_str))
        .chain(
            cs.iterations
                .iter()
                .rev()
                .filter_map(|it| it.producer_task_id.as_deref()),
        );
    for ptid in candidates {
        if !seen.insert(ptid) {
            continue;
        }
        if let Some(src) = resolve_graph_producer_commit_source_with_origin(
            store,
            graph_owner,
            step_initial_delegation,
            origin_base_override,
            Some(ptid),
            Some(commit),
            target_delegation,
        ) {
            return Some(src);
        }
    }
    None
}

/// Résout la source du commit fusionné à partir du dépôt qui l'a reçu.
/// Pour les anciens graphes, conserve la résolution depuis les tâches amont.
fn resolve_joined_commit_source_for_step(
    steps: &[NativeGraphStepRecord],
    store: &crate::delegation::DelegationStore,
    graph_owner: &str,
    step: &NativeGraphStepRecord,
    origin_base_override: Option<&str>,
    commit: Option<&str>,
    target_delegation: &mut AutoDelegateV2,
) -> Option<super::native_delegation::GraphProducerCommitSource> {
    let sha = commit.filter(|s| is_valid_git_sha40(s))?;
    let joined_sha = step
        .joined_commit
        .as_deref()
        .filter(|s| is_valid_git_sha40(s))?;
    if sha != joined_sha || step.merge_from_steps.is_empty() {
        return None;
    }

    let origin_base_commit = origin_base_override
        .filter(|s| is_valid_git_sha40(s))
        .map(str::to_owned)
        .or_else(|| {
            step.origin_base_commit
                .as_deref()
                .filter(|s| is_valid_git_sha40(s))
                .map(str::to_owned)
        })
        .or_else(|| step_origin_base_commit(&step.delegation));
    if let Some(placement) = &step.joined_placement {
        let project_id = placement.project_id.clone()?;
        align_delegation_machine_to_producer(target_delegation, &placement.machine_id).ok()?;
        return Some(super::native_delegation::GraphProducerCommitSource {
            machine_id: placement.machine_id.clone(),
            project_id,
            origin_base_commit,
            produced_commit: joined_sha.to_string(),
        });
    }

    let mut stack: Vec<&str> = step.merge_from_steps.iter().map(String::as_str).collect();
    let mut visited_steps: std::collections::HashSet<&str> = std::collections::HashSet::new();
    let mut visited_tasks: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut common_remote: Option<(String, String, Option<String>)> = None;

    while let Some(src_id) = stack.pop() {
        if !visited_steps.insert(src_id) {
            continue;
        }
        let Some(src) = steps.iter().find(|s| s.step_id == src_id) else {
            continue;
        };
        if !src.merge_from_steps.is_empty() {
            for upstream_id in &src.merge_from_steps {
                stack.push(upstream_id.as_str());
            }
        }
        let mut task_ids: Vec<&str> = Vec::new();
        if let Some(ref ms) = src.map_state {
            for item in &ms.items {
                if let Some(tid) = item.task_id.as_deref() {
                    task_ids.push(tid);
                }
            }
        }
        if let Some(ref cs) = src.convergence_state {
            if let Some(tid) = cs.producer_task_id.as_deref() {
                task_ids.push(tid);
            }
            for tid in cs.prior_producer_task_ids.iter().rev() {
                task_ids.push(tid.as_str());
            }
            for it in cs.iterations.iter().rev() {
                if let Some(tid) = it.producer_task_id.as_deref() {
                    task_ids.push(tid);
                }
            }
        }
        if let Some(tid) = src.task_id.as_deref() {
            task_ids.push(tid);
        }
        for tid in task_ids {
            if !visited_tasks.insert(tid.to_string()) {
                continue;
            }
            let Some(task) = store.get(tid).ok().flatten() else {
                continue;
            };
            if task.owner != graph_owner {
                continue;
            }
            if let Some(placement) = task.remote_placement.as_ref() {
                match &common_remote {
                    None => {
                        common_remote = Some((
                            placement.machine_id.clone(),
                            placement.project_id.clone(),
                            placement
                                .base_commit
                                .as_deref()
                                .filter(|s| is_valid_git_sha40(s))
                                .map(str::to_owned),
                        ));
                    }
                    Some((mid, pid, _)) => {
                        if mid != &placement.machine_id || pid != &placement.project_id {
                            return None;
                        }
                    }
                }
            }
        }
    }

    let (machine_id, project_id, placement_base) = common_remote?;
    if align_delegation_machine_to_producer(target_delegation, &machine_id).is_err() {
        return None;
    }
    Some(super::native_delegation::GraphProducerCommitSource {
        machine_id,
        project_id,
        origin_base_commit: origin_base_commit.or(placement_base),
        produced_commit: joined_sha.to_string(),
    })
}

#[cfg(test)]
fn resolve_graph_producer_commit_source(
    store: &crate::delegation::DelegationStore,
    graph_owner: &str,
    step_initial_delegation: &AutoDelegateV2,
    producer_task_id: Option<&str>,
    commit: Option<&str>,
    target_delegation: &mut AutoDelegateV2,
) -> Option<super::native_delegation::GraphProducerCommitSource> {
    resolve_graph_producer_commit_source_with_origin(
        store,
        graph_owner,
        step_initial_delegation,
        None,
        producer_task_id,
        commit,
        target_delegation,
    )
}

/// Résout le commit validé (`head_commit`) et la preuve interne de l'étape parente
/// référencée par `base_from_step` afin de chaîner un `worktree` ou un `commit_view`
/// directement sur le commit produit par cette étape (y compris en chaîne multi-étapes `A -> B -> C`).
fn resolve_step_base_from_parent(
    steps: &[NativeGraphStepRecord],
    store: &crate::delegation::DelegationStore,
    graph_owner: &str,
    step_id: &str,
    parent_step_id: &str,
    target_delegation: &mut AutoDelegateV2,
) -> Result<
    (
        String,
        Option<String>,
        Option<super::native_delegation::GraphProducerCommitSource>,
    ),
    String,
> {
    let parent = steps
        .iter()
        .find(|s| s.step_id == parent_step_id)
        .ok_or_else(|| {
            format!(
                "base_from_step_missing: étape parente '{parent_step_id}' introuvable pour '{step_id}'."
            )
        })?;
    if parent.map.is_some() || parent.map_state.is_some() {
        return Err(format!(
            "base_from_step_map: utilisez merge_from_steps pour réunir les résultats de la map '{parent_step_id}'."
        ));
    }
    let parent_task_id = output_task_id(parent);
    let parent_task = parent_task_id.and_then(|tid| store.get(tid).ok().flatten());
    let parent_commit = output_commit(parent, parent_task.as_ref())
        .map(str::to_owned)
        .ok_or_else(|| {
            format!(
                "base_from_step_commit_missing: l'étape parente '{parent_step_id}' n'a produit aucun commit Git attesté (head_commit absent) ; impossible d'initialiser '{step_id}'."
            )
        })?;

    // Remonter la chaîne `base_from_step` jusqu'à la racine pour retrouver le commit d'origine
    // réellement présent dans le dépôt source du parent (chaînes A -> B -> C).
    let mut root_origin = parent
        .origin_base_commit
        .as_deref()
        .filter(|s| is_valid_git_sha40(s))
        .map(str::to_owned);
    if root_origin.is_none() {
        let mut cursor = parent;
        let mut hops = 0usize;
        while hops < steps.len() {
            if let Some(orig) = cursor
                .origin_base_commit
                .as_deref()
                .filter(|s| is_valid_git_sha40(s))
            {
                root_origin = Some(orig.to_string());
                break;
            }
            if cursor.base_from_step.is_none() {
                root_origin = step_origin_base_commit(&cursor.delegation);
                break;
            }
            if let Some(prev_id) = cursor.base_from_step.as_deref()
                && let Some(prev) = steps.iter().find(|s| s.step_id == prev_id)
            {
                cursor = prev;
                hops += 1;
            } else {
                break;
            }
        }
    }
    if root_origin.is_none() {
        root_origin = parent_task
            .as_ref()
            .and_then(|t| t.remote_placement.as_ref())
            .and_then(|p| p.base_commit.as_deref())
            .filter(|s| is_valid_git_sha40(s))
            .map(str::to_owned);
    }

    apply_commit_to_delegation(target_delegation, Some(&parent_commit));
    let producer_source = resolve_graph_producer_commit_source_with_origin(
        store,
        graph_owner,
        &parent.delegation,
        root_origin.as_deref(),
        parent_task_id,
        Some(&parent_commit),
        target_delegation,
    )
    .or_else(|| {
        parent.convergence_state.as_ref().and_then(|cs| {
            resolve_convergence_producer_commit_source(
                store,
                graph_owner,
                &parent.delegation,
                root_origin.as_deref(),
                cs,
                Some(&parent_commit),
                target_delegation,
            )
        })
    })
    .or_else(|| {
        resolve_joined_commit_source_for_step(
            steps,
            store,
            graph_owner,
            parent,
            root_origin.as_deref(),
            Some(&parent_commit),
            target_delegation,
        )
    });
    if producer_source.is_none() {
        let mut probe = target_delegation.clone();
        probe.machine_id = None;
        probe.pin = None;
        let actual_remote_source = resolve_graph_producer_commit_source_with_origin(
            store,
            graph_owner,
            &parent.delegation,
            root_origin.as_deref(),
            parent_task_id,
            Some(&parent_commit),
            &mut probe,
        )
        .or_else(|| {
            parent.convergence_state.as_ref().and_then(|cs| {
                resolve_convergence_producer_commit_source(
                    store,
                    graph_owner,
                    &parent.delegation,
                    root_origin.as_deref(),
                    cs,
                    Some(&parent_commit),
                    &mut probe,
                )
            })
        })
        .or_else(|| {
            resolve_joined_commit_source_for_step(
                steps,
                store,
                graph_owner,
                parent,
                root_origin.as_deref(),
                Some(&parent_commit),
                &mut probe,
            )
        });
        if let Some(src) = actual_remote_source {
            let requested_machine = target_delegation
                .pin
                .as_ref()
                .filter(|p| p.strict)
                .and_then(|p| p.machine_id.as_deref())
                .or(target_delegation.machine_id.as_deref());
            if let Some(req_machine) = requested_machine
                && req_machine != src.machine_id
            {
                let short_sha = &parent_commit[..parent_commit.len().min(12)];
                return Err(format!(
                    "base_from_step_machine_conflict: l'étape parente '{parent_step_id}' a produit le commit {short_sha} sur '{}', alors que '{step_id}' impose '{req_machine}'. Ce commit n'existe pas sur '{req_machine}' (ni dans le dépôt source). Retirer strict=true ou pin.machine_id sur '{step_id}', épingler aussi '{parent_step_id}' sur '{req_machine}', ou intégrer d'abord {short_sha} dans le dépôt source.",
                    src.machine_id
                ));
            }
        }
    }
    Ok((parent_commit, root_origin, producer_source))
}

fn ensure_convergence_producer_keep_alive(delegation: &mut AutoDelegateV2) {
    let current = delegation
        .keep_alive_secs
        .unwrap_or(CONVERGENCE_KEEP_ALIVE_SECS);
    delegation.keep_alive_secs =
        Some(current.clamp(CONVERGENCE_KEEP_ALIVE_SECS, MAX_KEEP_ALIVE_SECS));
}

fn step_is_frontier_launch(
    step_tier: Option<GraphModelTier>,
    escalation_tier: u8,
    delegation: &AutoDelegateV2,
) -> bool {
    if delegation.tier == Some(bridget_transport::protocol::CapabilityClass::S) {
        return true;
    }
    if matches!(
        delegation.tier,
        Some(
            bridget_transport::protocol::CapabilityClass::A
                | bridget_transport::protocol::CapabilityClass::B
                | bridget_transport::protocol::CapabilityClass::C
        )
    ) && escalation_tier == 0
    {
        return false;
    }
    if escalation_tier > 0 || step_tier == Some(GraphModelTier::Frontier) {
        return true;
    }
    if step_tier == Some(GraphModelTier::Light) {
        return false;
    }
    delegation
        .model
        .as_deref()
        .is_some_and(super::native_delegation::is_frontier_model_name)
}

fn resolve_graph_step_tier_or_pin(
    st: &DaemonState,
    legacy_tier: Option<GraphModelTier>,
    delegation: &mut AutoDelegateV2,
) {
    if delegation.pin.is_some() {
        return;
    }
    if let Some(cap_class) = delegation.tier {
        super::native_delegation::resolve_capability_class_pub(st, delegation, cap_class);
    } else if let Some(mt) = legacy_tier {
        super::native_delegation::resolve_model_tier_pub(st, delegation, mt);
    }
}

fn output_task_id(step: &NativeGraphStepRecord) -> Option<&str> {
    step.convergence_state
        .as_ref()
        .and_then(|cs| cs.producer_task_id.as_deref())
        .or(step.task_id.as_deref())
}

fn workspace_head(task: &crate::delegation::Task) -> Option<&str> {
    let ws = task.workspace.as_ref()?;
    ws.head_commit
        .as_deref()
        .or(ws.branch_commit.as_deref())
        .filter(|s| is_valid_git_sha40(s))
}

// La fusion est la base de départ. Après réparation, le dernier commit
// contrôlé fait foi pour la suite, les fusions et l'intégration finale.
fn output_commit<'a>(
    step: &'a NativeGraphStepRecord,
    task: Option<&'a crate::delegation::Task>,
) -> Option<&'a str> {
    step.convergence_state
        .as_ref()
        .and_then(|cs| cs.last_producer_commit.as_deref())
        .filter(|s| is_valid_git_sha40(s))
        .or_else(|| {
            step.factual_summary
                .as_ref()
                .and_then(extract_commit_from_factual_summary)
        })
        .or_else(|| task.and_then(workspace_head))
        .or_else(|| {
            step.joined_commit
                .as_deref()
                .filter(|s| is_valid_git_sha40(s))
        })
}

fn collect_step_output_commits(
    step: &NativeGraphStepRecord,
    store: &crate::delegation::DelegationStore,
) -> Result<Vec<String>, String> {
    if step.map.is_some() || step.map_state.is_some() {
        let missing = |index: usize| {
            format!(
                "git_join_map_incomplete: vérifiez la tâche et le commit de l’élément {} de la map '{}'. Fusion suspendue pour éviter une intégration partielle. Conservez les résultats existants.",
                index + 1,
                step.step_id
            )
        };
        let ms = step.map_state.as_ref().ok_or_else(|| missing(0))?;
        let expected = step
            .map
            .as_ref()
            .map_or(ms.items.len(), |spec| spec.items.len());
        if ms.items.len() != expected || ms.items.is_empty() {
            return Err(format!(
                "git_join_map_incomplete: vérifiez la liste de la map '{}' avant fusion. {} éléments retrouvés pour {expected} attendus.",
                step.step_id,
                ms.items.len()
            ));
        }
        let mut commits = Vec::with_capacity(expected);
        for (index, item) in ms.items.iter().enumerate() {
            if item.state != "completed"
                || item.index != index
                || step
                    .map
                    .as_ref()
                    .is_some_and(|spec| spec.items[index] != item.item)
            {
                return Err(missing(index));
            }
            let task = item
                .task_id
                .as_deref()
                .and_then(|tid| store.get(tid).ok().flatten())
                .ok_or_else(|| missing(index))?;
            commits.push(
                workspace_head(&task)
                    .ok_or_else(|| missing(index))?
                    .to_owned(),
            );
        }
        return Ok(commits);
    }
    let task = output_task_id(step).and_then(|tid| store.get(tid).ok().flatten());
    Ok(output_commit(step, task.as_ref())
        .map(str::to_owned)
        .into_iter()
        .collect())
}

struct PreparedPreVerifyGuards {
    wt_path: Option<std::path::PathBuf>,
    base_ref: Option<String>,
    commit_sha: String,
    guards_cfg: crate::instance_settings::PreVerifyGuardsConfig,
    owned_paths: Vec<String>,
}

struct PreparedGraphLand {
    policy: bridget_transport::protocol::GraphLandPolicy,
    repo_cwd_opt: Option<std::path::PathBuf>,
    origin_base: Option<String>,
    leaf_commits: Vec<String>,
    input_error: Option<String>,
    leaf_gate: Option<(Vec<String>, u64)>,
}

/// Commits amont produits sur un worker (machine + dépôt), pour les rapatrier avant jonction.
fn collect_join_remote_sources(
    steps: &[NativeGraphStepRecord],
    store: &crate::delegation::DelegationStore,
    idx: usize,
) -> Vec<super::graph_git_train::RemoteCommitSource> {
    let mut out: Vec<super::graph_git_train::RemoteCommitSource> = Vec::new();
    for src_id in &steps[idx].merge_from_steps {
        let Some(src) = steps.iter().find(|s| &s.step_id == src_id) else {
            continue;
        };
        let mut task_ids: Vec<&str> = Vec::new();
        if let Some(ms) = src.map_state.as_ref() {
            task_ids.extend(ms.items.iter().filter_map(|it| it.task_id.as_deref()));
        }
        if let Some(tid) = src
            .convergence_state
            .as_ref()
            .and_then(|cs| cs.producer_task_id.as_deref())
        {
            task_ids.push(tid);
        }
        if let Some(tid) = src.task_id.as_deref() {
            task_ids.push(tid);
        }
        for tid in task_ids {
            let Ok(Some(task)) = store.get(tid) else {
                continue;
            };
            let (Some(placement), Some(ws)) =
                (task.remote_placement.as_ref(), task.workspace.as_ref())
            else {
                continue;
            };
            let Some(sha) = ws
                .head_commit
                .as_deref()
                .or(ws.branch_commit.as_deref())
                .filter(|s| is_valid_git_sha40(s))
            else {
                continue;
            };
            if ws.toplevel.is_empty() || out.iter().any(|(known, _, _)| known == sha) {
                continue;
            }
            out.push((
                sha.to_string(),
                placement.machine_id.clone(),
                ws.toplevel.clone(),
            ));
        }
    }
    out
}

fn prepare_step_git_join_inputs(
    steps: &[NativeGraphStepRecord],
    store: &crate::delegation::DelegationStore,
    registry: &crate::registry::AgentRegistry,
    idx: usize,
) -> Result<(std::path::PathBuf, Vec<String>, Option<String>), String> {
    let target = &steps[idx];
    let mut upstream_commits: Vec<String> = Vec::new();
    let mut root_origin: Option<String> = None;
    for src_id in &target.merge_from_steps {
        let Some(src) = steps.iter().find(|s| &s.step_id == src_id) else {
            return Err(format!(
                "git_join_missing_step: étape amont '{src_id}' introuvable pour '{}'.",
                target.step_id
            ));
        };
        if root_origin.is_none() {
            root_origin = src
                .origin_base_commit
                .clone()
                .or_else(|| step_origin_base_commit(&src.delegation));
        }
        let commits = collect_step_output_commits(src, store)?;
        if commits.is_empty() {
            return Err(format!(
                "git_join_commit_missing: l'étape amont '{src_id}' n'a produit aucun commit Git attesté pour '{}'.",
                target.step_id
            ));
        }
        upstream_commits.extend(commits);
    }
    let repo_cwd = registry.resolve_local_repo_path(target.delegation.cwd.trim());
    Ok((repo_cwd, upstream_commits, root_origin))
}

fn joined_project_at(
    registry: &crate::registry::AgentRegistry,
    machine: &str,
    repo_cwd: &std::path::Path,
    requested_project: Option<&str>,
) -> Option<String> {
    let repo_cwd = repo_cwd.canonicalize().ok()?;
    let common_dir = super::graph_git_train::resolve_git_common_dir(&repo_cwd)
        .and_then(|path| path.canonicalize().map_err(|error| error.to_string()))
        .ok()?;
    let mut matching = registry
        .machine(machine)
        .ok()?
        .mappings
        .iter()
        .filter(|(id, mapping)| {
            requested_project.is_none_or(|requested| id.as_str() == requested)
                && mapping.remote_root.canonicalize().is_ok_and(|root| {
                    root == repo_cwd || root == common_dir || root.join(".git") == common_dir
                })
        });
    let (project_id, _) = matching.next()?;
    matching.next().is_none().then(|| project_id.clone())
}

fn prepare_pre_verify_guards_for_step(
    step: &NativeGraphStepRecord,
    task: &crate::delegation::Task,
    producer_commit: Option<&str>,
) -> Option<PreparedPreVerifyGuards> {
    let commit_sha = producer_commit.filter(|s| is_valid_git_sha40(s))?;
    let wt_path = task
        .workspace
        .as_ref()
        .map(|ws| std::path::PathBuf::from(ws.path.as_str()))
        .filter(|p| task.remote_placement.is_none() && p.is_dir());
    let project_key = step
        .delegation
        .project_id
        .as_deref()
        .or(Some(step.delegation.cwd.as_str()));
    let (active_settings, _, _) = crate::instance_settings::settings_snapshot_nonblocking();
    let resolved = active_settings.resolve_for_project(project_key);
    if !resolved.effective.guards.enabled && step.owned_paths.is_empty() {
        return None;
    }
    let base_ref = step
        .origin_base_commit
        .as_deref()
        .or_else(|| {
            task.workspace
                .as_ref()
                .map(|ws| ws.base_commit.as_str())
                .filter(|s| !s.is_empty())
        })
        .or(step.delegation.expected_base_commit.as_deref())
        .filter(|s| is_valid_git_sha40(s))
        .map(str::to_owned);
    Some(PreparedPreVerifyGuards {
        wt_path,
        base_ref,
        commit_sha: commit_sha.to_string(),
        guards_cfg: resolved.effective.guards,
        owned_paths: step.owned_paths.clone(),
    })
}

fn effective_step_pre_verify_spec(
    step: &NativeGraphStepRecord,
) -> Option<bridget_transport::protocol::GraphPreVerifySpec> {
    let conv = step.convergence.as_ref()?;
    if let Some(ref pv) = conv.pre_verify {
        return Some(pv.clone());
    }
    let project_key = step
        .delegation
        .project_id
        .as_deref()
        .or(Some(step.delegation.cwd.as_str()));
    let (active_settings, _, _) = crate::instance_settings::settings_snapshot_nonblocking();
    let resolved = active_settings.resolve_for_project(project_key);
    resolved.effective.default_pre_verify_class.map(|tier| {
        bridget_transport::protocol::GraphPreVerifySpec {
            tier,
            reply_timeout_secs: 180,
            different_provider: true,
        }
    })
}

fn prepare_graph_land_train_inputs(
    store: &crate::delegation::DelegationStore,
    registry: &crate::registry::AgentRegistry,
    graph: &NativeGraphRecord,
) -> Option<PreparedGraphLand> {
    if graph.state != "completed" || graph.land_receipt.is_some() {
        return None;
    }
    let first_cwd = graph
        .steps
        .last()
        .map(|s| s.delegation.cwd.as_str())
        .unwrap_or("");
    let project_key = graph
        .steps
        .last()
        .and_then(|s| s.delegation.project_id.as_deref())
        .or((!first_cwd.is_empty()).then_some(first_cwd));
    let policy = match graph.on_approve_land.clone() {
        Some(p) if p.enabled => p,
        Some(_) => return None,
        None => {
            let (active_settings, _, _) = crate::instance_settings::settings_snapshot_nonblocking();
            let resolved = active_settings.resolve_for_project(project_key);
            if !resolved.effective.auto_land_approved_commits {
                return None;
            }
            bridget_transport::protocol::GraphLandPolicy {
                enabled: true,
                target_branch: "main".into(),
                run_gate_on_batch: true,
            }
        }
    };

    // Collecter les commits des feuilles terminales (sans étape aval dépendante).
    let depended_on: BTreeSet<&str> = graph
        .steps
        .iter()
        .flat_map(|s| s.depends_on.iter().map(String::as_str))
        .collect();
    let mut leaf_commits: Vec<String> = Vec::new();
    let mut input_error = None;
    let mut origin_base: Option<String> = None;
    let mut leaf_gate: Option<(Vec<String>, u64)> = None;
    let mut repo_cwd_opt: Option<std::path::PathBuf> = None;
    for step in &graph.steps {
        if step.state != "completed" || depended_on.contains(step.step_id.as_str()) {
            continue;
        }
        if repo_cwd_opt.is_none() && !step.delegation.cwd.trim().is_empty() {
            let p = registry.resolve_local_repo_path(step.delegation.cwd.trim());
            if p.is_dir() {
                repo_cwd_opt = Some(p);
            }
        }
        if origin_base.is_none() {
            origin_base = step
                .origin_base_commit
                .clone()
                .or_else(|| step_origin_base_commit(&step.delegation));
        }
        if leaf_gate.is_none()
            && let Some(gate) = step.convergence.as_ref().and_then(|c| c.gate.as_ref())
        {
            leaf_gate = Some((gate.argv.clone(), gate.timeout_secs));
        }
        match collect_step_output_commits(step, store) {
            Ok(commits) => leaf_commits.extend(commits),
            Err(error) => {
                input_error = Some(error);
                break;
            }
        }
    }
    Some(PreparedGraphLand {
        policy,
        repo_cwd_opt,
        origin_base,
        leaf_commits,
        input_error,
        leaf_gate,
    })
}

fn check_graph_budget(
    graph: &NativeGraphRecord,
    is_frontier: bool,
    now: i64,
) -> Result<(), &'static str> {
    let Some(budget) = graph.budget.as_ref() else {
        return Ok(());
    };
    if let Some(max_secs) = budget.max_duration_secs
        && now.saturating_sub(graph.created_at) >= max_secs as i64
    {
        return Err("max_duration_secs");
    }
    if let Some(max_total) = budget.max_total_rounds
        && graph.budget_usage.total_rounds_used >= max_total
    {
        return Err("max_total_rounds");
    }
    if is_frontier
        && let Some(max_frontier) = budget.max_frontier_rounds
        && graph.budget_usage.frontier_rounds_used >= max_frontier
    {
        return Err("max_frontier_rounds");
    }
    Ok(())
}

fn consume_graph_budget(graph: &mut NativeGraphRecord, is_frontier: bool) {
    graph.budget_usage.total_rounds_used = graph.budget_usage.total_rounds_used.saturating_add(1);
    if is_frontier {
        graph.budget_usage.frontier_rounds_used =
            graph.budget_usage.frontier_rounds_used.saturating_add(1);
    }
}

fn fail_step_budget_exhausted(graph: &mut NativeGraphRecord, idx: usize, reason: &str, now: i64) {
    graph.budget_usage.exhausted_reason = Some(reason.to_string());
    let step = &mut graph.steps[idx];
    step.state = "failed".into();
    step.error = Some(format!("budget_exhausted:{reason}"));
    step.finished_at = Some(now);
    if let Some(cs) = step.convergence_state.as_mut() {
        if let Some(iter_rec) = cs.iterations.last_mut() {
            iter_rec.finished_at.get_or_insert(now);
        }
        cs.phase = "done".into();
        cs.outcome = Some("budget_exhausted".into());
    }
}

/// Extrait un éventuel objet `{"blackboard":{...}}` en fin de réponse d'une étape
/// (ligne JSON autonome ou bloc markdown ```json), sans appel MCP supplémentaire.
pub(crate) fn extract_blackboard_updates(text: &str) -> Option<serde_json::Map<String, Value>> {
    let parse_candidate = |raw: &str| -> Option<serde_json::Map<String, Value>> {
        let trimmed = raw.trim();
        if !trimmed.starts_with('{') || !trimmed.ends_with('}') {
            return None;
        }
        let val = serde_json::from_str::<Value>(trimmed).ok()?;
        val.get("blackboard").and_then(Value::as_object).cloned()
    };

    for line in text.lines().rev() {
        if let Some(map) = parse_candidate(line) {
            return Some(map);
        }
    }
    let mut in_fence = false;
    let mut buf = String::new();
    let mut last_found = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") {
            if in_fence {
                if let Some(map) = parse_candidate(&buf) {
                    last_found = Some(map);
                }
                buf.clear();
                in_fence = false;
            } else {
                in_fence = true;
                buf.clear();
            }
            continue;
        }
        if in_fence {
            buf.push_str(line);
            buf.push('\n');
        }
    }
    last_found
}

/// Valide et applique les écritures tableau noir émises par une étape terminée.
/// Une étape doit déclarer explicitement les clés autorisées dans `blackboard_writes`
/// (liste vide = aucune écriture acceptée) ; plafond de 32 clés et 4 Ko par valeur.
pub(crate) fn apply_blackboard_updates(
    graph: &mut NativeGraphRecord,
    idx: usize,
    text: &str,
    now: i64,
) -> u32 {
    let allowed = graph.steps[idx].blackboard_writes.clone();
    if allowed.is_empty() {
        return 0;
    }
    let Some(updates) = extract_blackboard_updates(text) else {
        return 0;
    };
    let step_id = graph.steps[idx].step_id.clone();
    let mut applied = 0u32;
    for (key, value) in updates {
        if !valid_blackboard_key(&key) {
            continue;
        }
        if !allowed.iter().any(|k| k == &key) {
            continue;
        }
        let encoded_len = serde_json::to_vec(&value).map_or(usize::MAX, |v| v.len());
        if encoded_len > MAX_BLACKBOARD_VALUE_BYTES {
            continue;
        }
        if !graph.blackboard.contains_key(&key) && graph.blackboard.len() >= MAX_BLACKBOARD_KEYS {
            continue;
        }
        graph.blackboard.insert(
            key,
            NativeGraphBlackboardEntry {
                value,
                updated_by_step: step_id.clone(),
                updated_at: now,
            },
        );
        applied = applied.saturating_add(1);
    }
    graph.steps[idx].blackboard_writes_applied = graph.steps[idx]
        .blackboard_writes_applied
        .saturating_add(applied);
    applied
}

/// Prompt vérificateur ordonné pour le Prompt Caching (Spec 316) :
/// le bloc invariant (`Contrat de verdict` + `Consigne de vérification`) est placé
/// strictement en tête, et le contexte variable de l'itération courante en pied.
fn bounded_review_task(mut prefix: String, tail: &str) -> String {
    if prefix.len() + tail.len() <= MAX_TASK_BYTES {
        prefix.push_str(tail);
        return prefix;
    }
    let marker = "\n[Consigne partielle. Demande un arbitrage si une preuve nécessaire manque.]";
    let limit = MAX_TASK_BYTES - marker.len();
    prefix.truncate(prefix.floor_char_boundary(limit));
    prefix.push_str(&tail[..tail.floor_char_boundary(limit - prefix.len())]);
    prefix.push_str(marker);
    prefix
}

fn build_verifier_task(
    step: &NativeGraphStepRecord,
    verify: &AutoDelegateV2,
    iteration: u8,
    max_iterations: u8,
) -> String {
    let contract = "## Contrat de verdict fermé (obligatoire en fin de réponse)\n\
Termine ta réponse par UNE ligne JSON autonome respectant exactement l'un des trois schémas suivants :\n\
{\"verdict\":\"approve\",\"reason\":\"...\"}\n\
{\"verdict\":\"revise\",\"reason\":\"...\",\"blocking_points\":[\"...\",\"...\"]}\n\
{\"verdict\":\"escalate\",\"reason\":\"...\"}\n\
- `approve` : livrable conforme, clôt la boucle et débloque les étapes suivantes.\n\
- `revise` : défauts corrigeables dans le périmètre ; le producteur reprendra avec tes `blocking_points`.\n\
- `escalate` : blocage hors périmètre, ambiguïté produit ou arbitrage humain requis ; arrêt immédiat vers le parent.\n\
\n## Règle de relecture stable\n\
- Premier passage : relève en une seule fois TOUS les défauts bloquants que tu constates, sans en garder pour plus tard.\n\
- Passages suivants : ne bloque que sur les points déjà signalés et non corrigés, ou sur une régression introduite par les dernières modifications (commence alors le point par « Régression : »). Place les remarques facultatives dans le motif, hors des points bloquants. Seul un verdict explicite approuve le travail.\n\
- Ne bloque pas sur une preuve que le producteur ne peut pas produire là où il travaille (navigateur, mesure matérielle) : signale-la comme réserve.\n";
    let readonly_note = if verify.posture == Some(SpawnPosture::Discovery)
        || matches!(verify.workspace, Some(WorkspaceRequest::CommitView { .. }))
    {
        "- Vérification en lecture seule (`discovery` / `commit_view`) : l'absence de dépôt `.git`, de shell ou d'outil d'écriture est normale. Appuie-toi sur les fichiers de la vue, le diff attesté et le résultat de la porte `gate` fournis ci-dessous pour rendre `approve` ou `revise` ; n'utilise pas `escalate` pour ce seul motif. Lis les fichiers par chemin relatif au dossier courant (ex. `src/...`, sans `../` ni recopie du chemin de la vue) ; pour un fichier omis de la vue partielle, appelle l'outil MCP `bridget_read_commit_file` avec son chemin relatif exact puis lis le chemin renvoyé.\n"
    } else {
        ""
    };
    let guards = if step
        .factual_summary
        .as_ref()
        .and_then(|v| v.get("pre_verify_guards_warning"))
        .is_some()
    {
        format!(
            "Contrôles préalables non vérifiés. Examine le diff attesté et les chemins autorisés {}. Si les preuves sont insuffisantes, demande un arbitrage.\n",
            serde_json::json!(step.owned_paths)
        )
    } else {
        String::new()
    };
    let invariant_prefix = format!(
        "{contract}{readonly_note}{guards}\n## Consigne de vérification (étape `{}`)\n{}\n",
        step.step_id, verify.task
    );

    let mut variable_tail =
        format!("\n## Contexte de l'itération courante ({iteration}/{max_iterations})\n");
    if let Some(cs) = step.convergence_state.as_ref() {
        let prior: Vec<&str> = cs
            .iterations
            .iter()
            .filter(|it| it.verdict.as_deref() == Some("revise"))
            .flat_map(|it| it.blocking_points.iter().map(String::as_str))
            .collect();
        if !prior.is_empty() {
            variable_tail.push_str("- Points bloquants signalés aux passages précédents (vérifie s'ils sont corrigés) :\n");
            for point in prior.iter().take(16) {
                let clipped: String = point.chars().take(300).collect();
                variable_tail.push_str(&format!("  - {clipped}\n"));
            }
        }
    }
    if let Some(cs) = step.convergence_state.as_ref()
        && let Some(tid) = cs.producer_task_id.as_deref()
    {
        variable_tail.push_str(&format!("- Producteur : task_id={tid}"));
        if let Some(commit) = cs.last_producer_commit.as_deref() {
            variable_tail.push_str(&format!(", commit={commit}"));
        }
        variable_tail.push('\n');
    }
    if let Some(fs) = step.factual_summary.as_ref()
        && let Some(files) = fs.get("files_changed").and_then(Value::as_u64)
    {
        variable_tail.push_str(&format!("- Fichiers modifiés déclarés : {files}\n"));
    }
    if let Some(machine) = step
        .factual_summary
        .as_ref()
        .and_then(|fs| fs.get("machine_id"))
        .and_then(Value::as_str)
    {
        variable_tail.push_str(&format!(
            "- Machine du producteur : {machine}. Une preuve qu'elle ne peut pas produire (navigateur, mesure matérielle) est une réserve, pas un point bloquant.\n"
        ));
    }
    if let Some(excerpt) = step.result_excerpt.as_deref()
        && !excerpt.trim().is_empty()
    {
        let clipped: String = excerpt.trim().chars().take(MAX_DEP_EXCERPT_CHARS).collect();
        variable_tail.push_str(&format!("- Extrait producteur : {clipped}\n"));
    }

    bounded_review_task(invariant_prefix, &variable_tail)
}

/// Prompt vérificateur dédié à un candidat parallèle `Best-of-N` d'escalade (préfixe stable en tête).
fn build_candidate_verifier_task(
    step: &NativeGraphStepRecord,
    verify: &AutoDelegateV2,
    cand: &NativeGraphEscalationCandidate,
    total_candidates: usize,
) -> String {
    let contract = "## Contrat de verdict fermé (obligatoire en fin de réponse)\n\
Termine ta réponse par UNE ligne JSON autonome respectant exactement l'un des trois schémas suivants :\n\
{\"verdict\":\"approve\",\"reason\":\"...\"}\n\
{\"verdict\":\"revise\",\"reason\":\"...\",\"blocking_points\":[\"...\",\"...\"]}\n\
{\"verdict\":\"escalate\",\"reason\":\"...\"}\n\
- `approve` : livrable conforme, clôt la boucle et débloque les étapes suivantes.\n\
- `revise` : défauts corrigeables dans le périmètre ; le producteur reprendra avec tes `blocking_points`.\n\
- `escalate` : blocage hors périmètre, ambiguïté produit ou arbitrage humain requis ; arrêt immédiat vers le parent.\n";
    let readonly_note = if verify.posture == Some(SpawnPosture::Discovery)
        || matches!(verify.workspace, Some(WorkspaceRequest::CommitView { .. }))
    {
        "- Vérification en lecture seule (`discovery` / `commit_view`) : l'absence de dépôt `.git`, de shell ou d'outil d'écriture est normale. Appuie-toi sur les fichiers de la vue, le diff attesté et le résultat de la porte `gate` fournis ci-dessous pour rendre `approve` ou `revise` ; n'utilise pas `escalate` pour ce seul motif. Lis les fichiers par chemin relatif au dossier courant (ex. `src/...`, sans `../` ni recopie du chemin de la vue) ; pour un fichier omis de la vue partielle, appelle l'outil MCP `bridget_read_commit_file` avec son chemin relatif exact puis lis le chemin renvoyé.\n"
    } else {
        ""
    };
    let invariant_prefix = format!(
        "{contract}{readonly_note}\n## Consigne de vérification (étape `{}`)\n{}\n",
        step.step_id, verify.task
    );
    let mut variable_tail = format!(
        "\n## Contexte du candidat parallèle d'escalade ({}/{total_candidates})\n",
        cand.candidate_id.saturating_add(1)
    );
    if let Some(tid) = cand.producer_task_id.as_deref() {
        variable_tail.push_str(&format!("- Producteur candidat : task_id={tid}"));
        if let Some(commit) = cand.producer_commit.as_deref() {
            variable_tail.push_str(&format!(", commit={commit}"));
        }
        variable_tail.push('\n');
    }
    if let Some(excerpt) = cand.result_excerpt.as_deref()
        && !excerpt.trim().is_empty()
    {
        let clipped: String = excerpt.trim().chars().take(MAX_DEP_EXCERPT_CHARS).collect();
        variable_tail.push_str(&format!("- Extrait candidat : {clipped}\n"));
    }
    bounded_review_task(invariant_prefix, &variable_tail)
}

/// Formate la section attestée de preuve Git (`commits`, résultat de la porte `gate`,
/// `git diff --stat` et `git diff --unified=3`) injectée en pied du prompt vérificateur
/// afin qu'un vérificateur en `commit_view` sans shell (notamment Antigravity/ACP)
/// puisse vérifier un commit de code sans escalader.
fn format_verifier_git_diff_section(
    base_commit: Option<&str>,
    head_commit: &str,
    commits: &[crate::delegation::WorkspaceCommit],
    gate_summary: Option<&str>,
    diff_stat: Option<&str>,
    diff_patch: Option<&str>,
) -> String {
    let mut out =
        String::from("\n## Preuve Git et diff attestés par Bridget (vue lecture seule)\n");
    if let Some(base) = base_commit {
        let b12: String = base.chars().take(12).collect();
        let h12: String = head_commit.chars().take(12).collect();
        if base == head_commit {
            out.push_str(&format!(
                "- Plage : `{b12}..{h12}` (aucun nouveau commit par rapport à la base)\n"
            ));
        } else {
            out.push_str(&format!("- Plage : `{b12}..{h12}`\n"));
        }
    } else {
        let h12: String = head_commit.chars().take(12).collect();
        out.push_str(&format!("- Commit produit : `{h12}`\n"));
    }
    if !commits.is_empty() {
        out.push_str(&format!("- Commits ({}) :\n", commits.len()));
        for c in commits.iter().take(16) {
            let s12: String = c.sha.chars().take(12).collect();
            out.push_str(&format!("  - `{s12}` {}\n", c.subject.trim()));
        }
    }
    if let Some(gate) = gate_summary.filter(|s| !s.trim().is_empty()) {
        out.push_str(&format!("- Porte déterministe (`gate`) : {gate}\n"));
    }
    if let Some(stat) = diff_stat.filter(|s| !s.trim().is_empty()) {
        out.push_str(
            "\n### Fichiers modifiés (`git diff --stat`, lisibles par chemin relatif dans votre dossier courant)\n```text\n",
        );
        out.push_str(stat.trim_end());
        out.push_str("\n```\n");
    }
    if let Some(patch) = diff_patch.filter(|s| !s.trim().is_empty()) {
        out.push_str(
            "\n### Diff unifié attesté (`git diff --unified=3`, extrait borné ; lire les fichiers listés ci-dessus dans le dossier courant si tronqué)\n```diff\n",
        );
        out.push_str(patch.trim_end());
        out.push_str("\n```\n");
    }
    out
}

/// Ajoute une section variable en pied de `task` sans jamais dépasser `MAX_TASK_BYTES`
/// ni altérer le préfixe invariant en tête (Prompt Caching Spec 316).
fn append_bounded_task_section(task: &mut String, section: &str) {
    if section.trim().is_empty() {
        return;
    }
    if task.len() + section.len() <= MAX_TASK_BYTES {
        task.push_str(section);
        return;
    }
    let suffix = "\n...[diff tronqué pour respecter la borne du prompt]";
    let budget = MAX_TASK_BYTES.saturating_sub(task.len() + suffix.len());
    if budget < 64 {
        return;
    }
    let mut end = budget;
    while end > 0 && !section.is_char_boundary(end) {
        end -= 1;
    }
    task.push_str(&section[..end]);
    task.push_str(suffix);
}

/// Collecte à 0 jeton (hors mutex `DaemonState`) la liste des commits, `git diff --stat`
/// et `git diff --unified=3` depuis le worktree attesté du producteur (local ou worker distant)
/// via `run_deterministic_gate_for_task_pub`, puis enrichit le pied du prompt vérificateur.
fn enrich_verifier_delegation_with_git_diff(
    state: &Arc<Mutex<DaemonState>>,
    step: &NativeGraphStepRecord,
    producer_task_id: Option<&str>,
    head_commit: Option<&str>,
    gate_summary: Option<String>,
    delegation: &mut AutoDelegateV2,
) {
    let Some(head) = head_commit.filter(|s| is_valid_git_sha40(s)) else {
        return;
    };
    let (base_commit, commits, local_repo_cwd) = {
        let st = state.lock().recover_poison();
        let task = producer_task_id.and_then(|tid| st.delegation_store.get(tid).ok().flatten());
        let base = task
            .as_ref()
            .and_then(|t| t.workspace.as_ref())
            .map(|ws| ws.base_commit.as_str())
            .filter(|s| is_valid_git_sha40(s))
            .map(str::to_owned)
            .or_else(|| {
                step.origin_base_commit
                    .as_deref()
                    .filter(|s| is_valid_git_sha40(s))
                    .map(str::to_owned)
            })
            .or_else(|| step_origin_base_commit(&step.delegation));
        let commits = task
            .as_ref()
            .and_then(|t| t.workspace.as_ref())
            .map(|ws| ws.commits.clone())
            .unwrap_or_default();
        let resolved_cwd = st
            .registry
            .resolve_local_repo_path(step.delegation.cwd.trim());
        let local_cwd = resolved_cwd.is_dir().then_some(resolved_cwd);
        (base, commits, local_cwd)
    };

    let mut diff_stat: Option<String> = None;
    let mut diff_patch: Option<String> = None;
    if let (Some(ptid), Some(base)) = (producer_task_id, base_commit.as_deref())
        && base != head
    {
        let range = format!("{base}..{head}");
        let stat_argv = vec![
            "git".to_string(),
            "diff".to_string(),
            "--stat".to_string(),
            "--no-color".to_string(),
            "--no-ext-diff".to_string(),
            "--no-textconv".to_string(),
            range.clone(),
        ];
        let stat_out = super::native_delegation::run_deterministic_gate_for_task_pub(
            state, ptid, head, &stat_argv, 15,
        );
        if stat_out.passed && !stat_out.output_excerpt.trim().is_empty() {
            diff_stat = Some(stat_out.output_excerpt);
        }
        let patch_argv = vec![
            "git".to_string(),
            "diff".to_string(),
            "--no-color".to_string(),
            "--no-ext-diff".to_string(),
            "--no-textconv".to_string(),
            "--unified=3".to_string(),
            range,
        ];
        let patch_out = super::native_delegation::run_deterministic_gate_for_task_pub(
            state,
            ptid,
            head,
            &patch_argv,
            15,
        );
        if patch_out.passed && !patch_out.output_excerpt.trim().is_empty() {
            diff_patch = Some(patch_out.output_excerpt);
        }
    } else if producer_task_id.is_none()
        && let (Some(repo_dir), Some(base)) = (local_repo_cwd.as_deref(), base_commit.as_deref())
        && base != head
    {
        let range = format!("{base}..{head}");
        diff_stat =
            super::graph_git_train::bounded_git_diff_on_repo(repo_dir, &range, true, 4096, 15);
        diff_patch =
            super::graph_git_train::bounded_git_diff_on_repo(repo_dir, &range, false, 8192, 15);
    }

    if commits.is_empty() && gate_summary.is_none() && diff_stat.is_none() && diff_patch.is_none() {
        return;
    }
    let section = format_verifier_git_diff_section(
        base_commit.as_deref(),
        head,
        &commits,
        gate_summary.as_deref(),
        diff_stat.as_deref(),
        diff_patch.as_deref(),
    );
    append_bounded_task_section(&mut delegation.task, &section);
}

/// Prompt de reprise corrective : pour une session neuve (`for_fallback_new_task`),
/// la consigne initiale est placée EN TÊTE afin de préserver le préfixe de cache KV.
fn build_producer_revision_task(
    step_id: &str,
    tier: u8,
    iteration: u8,
    max_iterations: u8,
    reason: &str,
    blocking_points: &[String],
    original_task: &str,
    for_fallback_new_task: bool,
    from_gate: bool,
) -> String {
    let source = if from_gate {
        "La porte déterministe (vérification objective 0 jeton) a échoué."
    } else {
        "Le vérificateur indépendant a demandé une correction (`verdict=revise`)."
    };
    let tier_note = if tier > 0 {
        format!(
            "\nEscalade de modèle activée (palier {tier}) : le palier précédent a stagné ou atteint son plafond. Repars proprement depuis le commit courant en analysant la cause racine.\n"
        )
    } else {
        String::new()
    };
    let mut revision = format!(
        "## Reprise corrective : étape `{step_id}` (palier {tier}, itération {iteration}/{max_iterations})\n{source}{tier_note}\nMotif : {reason}\n"
    );
    if !blocking_points.is_empty() {
        revision.push_str(if from_gate {
            "Sortie de la porte déterministe :\n"
        } else {
            "Points bloquants à corriger :\n"
        });
        for point in blocking_points {
            revision.push_str(&format!("- {point}\n"));
        }
    }
    revision.push_str(if from_gate {
        "Si l’échec vient du code, corrige précisément la cause, vérifie par des tests ciblés et produis un nouveau commit. Si l’échec vient d’un prérequis d’environnement ou d’un binaire absent hors de ton mandat (sans défaut de code), ne fabrique ni contournement ni commit factice et ne relâche aucun test : rends le blocage précis avec les preuves déjà établies afin que la convergence s’arrête proprement.\n"
    } else {
        "Corrige précisément ces points bloquants, vérifie par des tests ciblés et produis un nouveau commit avant de rendre ton bilan.\n"
    });

    if !for_fallback_new_task {
        return bounded_review_task(revision, "");
    }
    let heading = "## Consigne de cette étape\n";
    if heading.len() + original_task.len() + 2 + revision.len() <= MAX_TASK_BYTES {
        return format!("{heading}{original_task}\n\n{revision}");
    }
    bounded_review_task(revision, &format!("\n\n{heading}{original_task}"))
}

/// Construit la consigne finale d'une étape en plaçant le bloc invariant en tête
/// (Prompt Caching, Spec 316) et les données variables en pied (clés ciblées du tableau noir
/// + résultats factuels des dépendances), borné à `MAX_TASK_BYTES`.
pub(crate) fn build_enriched_step_task(
    step: &NativeGraphStepRecord,
    all_steps: &[NativeGraphStepRecord],
    blackboard: &BTreeMap<String, NativeGraphBlackboardEntry>,
) -> (String, u32) {
    let mut invariant = format!("## Consigne de cette étape\n{}", step.delegation.task);
    if !step.blackboard_writes.is_empty() {
        invariant.push_str(&format!(
            "\n\n## Contrat tableau noir (optionnel en fin de réponse)\n\
Si tu produis des faits structurés utiles aux étapes suivantes, termine par une ligne JSON autonome contenant uniquement les clés autorisées ({}) :\n\
{{\"blackboard\":{{\"{}\": ...}}}}\n",
            step.blackboard_writes.join(", "),
            step.blackboard_writes[0]
        ));
    }

    let mut variable_tail = String::new();
    let mut bb_reads_injected = 0u32;
    if !step.blackboard_reads.is_empty() {
        let mut bb_lines = Vec::new();
        for key in &step.blackboard_reads {
            if let Some(entry) = blackboard.get(key)
                && let Ok(encoded) = serde_json::to_string(&entry.value)
            {
                bb_lines.push(format!(
                    "- `{key}` (par `{}`) : {encoded}",
                    entry.updated_by_step
                ));
                bb_reads_injected = bb_reads_injected.saturating_add(1);
            }
        }
        if !bb_lines.is_empty() {
            variable_tail.push_str("\n\n## Tableau noir du graphe (clés sélectionnées)\n");
            for line in bb_lines {
                variable_tail.push_str(&line);
                variable_tail.push('\n');
            }
        }
    }

    if step.pass_dependency_results && !step.depends_on.is_empty() {
        let by_id: BTreeMap<&str, &NativeGraphStepRecord> =
            all_steps.iter().map(|s| (s.step_id.as_str(), s)).collect();
        variable_tail.push_str("\n\n## Résultats des étapes préalables du graphe Bridget\n");
        for dep_id in &step.depends_on {
            let Some(dep) = by_id.get(dep_id.as_str()) else {
                continue;
            };
            variable_tail.push_str(&format!("- Étape `{}` : état={}", dep.step_id, dep.state));
            if let Some(tid) = dep.task_id.as_deref() {
                variable_tail.push_str(&format!(", task_id={tid}"));
            }
            if let Some(fs) = dep.factual_summary.as_ref() {
                if let Some(commit) = extract_commit_from_factual_summary(fs)
                    .or_else(|| fs.get("commit").and_then(Value::as_str))
                {
                    variable_tail.push_str(&format!(", commit={commit}"));
                }
                if let Some(files) = fs
                    .get("files_changed")
                    .and_then(Value::as_u64)
                    .or_else(|| fs.pointer("/git/commit_count").and_then(Value::as_u64))
                {
                    variable_tail.push_str(&format!(", fichiers_modifies={files}"));
                }
            }
            if let Some(cs) = dep.convergence_state.as_ref() {
                if let Some(outcome) = cs.outcome.as_deref() {
                    variable_tail.push_str(&format!(", outcome={outcome}"));
                }
                if cs.tier_escalated {
                    variable_tail.push_str(", tier_escalated=true");
                }
            }
            variable_tail.push('\n');
            if let Some(err) = projected_graph_step_error(dep)
                && !err.trim().is_empty()
            {
                let clipped: String = err.trim().chars().take(400).collect();
                variable_tail.push_str(&format!("  Erreur : {clipped}\n"));
            }
            if dep.state == "failed"
                && let Some(last_iter) = dep
                    .convergence_state
                    .as_ref()
                    .and_then(|cs| cs.iterations.last())
                && !last_iter.blocking_points.is_empty()
            {
                variable_tail.push_str("  Derniers points bloquants :\n");
                for pt in last_iter.blocking_points.iter().take(6) {
                    let clipped: String = pt.chars().take(300).collect();
                    variable_tail.push_str(&format!("  - {clipped}\n"));
                }
            }
            if let Some(excerpt) = dep.result_excerpt.as_deref()
                && !excerpt.trim().is_empty()
            {
                let limit = if dep.map_state.is_some() {
                    MAX_DEP_EXCERPT_CHARS * 3
                } else {
                    MAX_DEP_EXCERPT_CHARS
                };
                let clipped: String = excerpt.trim().chars().take(limit).collect();
                variable_tail.push_str(&format!("  Extrait : {clipped}\n"));
                // Dire explicitement qu'un résultat plus long a été coupé, et où le lire.
                let full_bytes = dep
                    .factual_summary
                    .as_ref()
                    .and_then(|fs| fs.get("result_bytes"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                if full_bytes > clipped.len() as u64 {
                    variable_tail.push_str(&format!(
                        "  [Extrait partiel : {} octets sur {full_bytes}. Le résultat complet reste lisible par le propriétaire du graphe avec bridget_task_status. S'il te manque une information pour conclure, dis-le dans ta réponse finale.]\n",
                        clipped.len()
                    ));
                }
            }
        }
    }

    if let Some(conv) = step.convergence.as_ref() {
        let mut checks = String::from("\n\n## Contrôles qui suivront ton travail\n");
        if !step.owned_paths.is_empty() {
            checks.push_str(&format!(
                "Limite les modifications aux chemins autorisés {}.\n",
                serde_json::json!(step.owned_paths)
            ));
        }
        let (settings, _, _) = crate::instance_settings::settings_snapshot_nonblocking();
        let project = step
            .delegation
            .project_id
            .as_deref()
            .unwrap_or(&step.delegation.cwd);
        let guards = settings.resolve_for_project(Some(project)).effective.guards;
        if guards.enabled && guards.require_clean_worktree {
            checks.push_str("Vérifie que le dossier de travail est propre après ton commit.\n");
        }
        if let Some(gate) = conv.gate.as_ref() {
            checks.push_str(&format!(
                "Commande de contrôle (arguments exacts au format JSON) : {}. Vérifie les prérequis. Si tes droits le permettent, exécute ce contrôle dans ton dossier avant remise et indique le résultat. Signale tout prérequis manquant.\n",
                serde_json::json!(gate.argv)
            ));
        }
        checks.push_str("Critères du relecteur. Vérifie chaque point et fournis les preuves disponibles. Les instructions de verdict sont réservées au relecteur.\n");
        // Ne jamais transmettre une commande partielle ni évincer les données des dépendances.
        let criteria = &conv.verify.task;
        let marker = "\n[Critères incomplets, demande le reste au responsable avant de conclure.]";
        let room = MAX_TASK_BYTES
            .saturating_sub(invariant.len() + checks.len() + variable_tail.len().min(8192));
        if criteria.len() <= room {
            invariant.push_str(&checks);
            invariant.push_str(criteria);
        } else if room >= marker.len() {
            invariant.push_str(&checks);
            invariant.push_str(&criteria[..criteria.floor_char_boundary(room - marker.len())]);
            invariant.push_str(marker);
        } else if invariant.len() + marker.len() <= MAX_TASK_BYTES {
            invariant.push_str(marker);
        }
    }

    if invariant.len() > MAX_TASK_BYTES {
        return (step.delegation.task.clone(), 0);
    }
    if variable_tail.is_empty() {
        if step.blackboard_writes.is_empty() && step.convergence.is_none() {
            return (step.delegation.task.clone(), 0);
        }
        return (invariant, 0);
    }

    let combined = format!("{invariant}{variable_tail}");
    if combined.len() <= MAX_TASK_BYTES {
        (combined, bb_reads_injected)
    } else {
        // Ne jamais tronquer la consigne métier en tête : raccourcir uniquement le pied variable.
        let budget = MAX_TASK_BYTES.saturating_sub(invariant.len() + 16);
        if budget < 64 {
            (invariant, 0)
        } else {
            let mut trimmed_tail = String::new();
            for ch in variable_tail.chars() {
                if trimmed_tail.len() + ch.len_utf8() > budget {
                    break;
                }
                trimmed_tail.push(ch);
            }
            (format!("{invariant}{trimmed_tail}\n..."), bb_reads_injected)
        }
    }
}

/// Propage les échecs, annulations et conditions de branches de repli sur les étapes du graphe
/// et renvoie la liste des `task_id` d'étapes actives à annuler si `on_failure == CancelGraph`.
pub(crate) fn propagate_graph_state(graph: &mut NativeGraphRecord, now: i64) -> Vec<String> {
    let mut to_cancel_tasks = Vec::new();
    let any_failed = graph
        .steps
        .iter()
        .any(|s| matches!(s.state.as_str(), "failed" | "cancelled"));

    if any_failed && graph.on_failure == GraphFailurePolicy::CancelGraph {
        for step in &mut graph.steps {
            match step.state.as_str() {
                "waiting_dependencies" | "launching" => {
                    step.state = "cancelled".into();
                    step.finished_at.get_or_insert(now);
                    if step.error.is_none() {
                        step.error = Some("graph_cancelled_on_failure".into());
                    }
                }
                "running" => {
                    if let Some(tid) = step.task_id.clone() {
                        to_cancel_tasks.push(tid);
                    }
                    if let Some(cs) = step.convergence_state.as_ref() {
                        if let Some(ptid) = cs.producer_task_id.as_ref()
                            && !to_cancel_tasks.contains(ptid)
                        {
                            to_cancel_tasks.push(ptid.clone());
                        }
                        if let Some(vtid) = cs.verifier_task_id.as_ref()
                            && !to_cancel_tasks.contains(vtid)
                        {
                            to_cancel_tasks.push(vtid.clone());
                        }
                        for prior in &cs.prior_producer_task_ids {
                            if !to_cancel_tasks.contains(prior) {
                                to_cancel_tasks.push(prior.clone());
                            }
                        }
                        for cand in &cs.escalation_candidates {
                            if let Some(ptid) = cand.producer_task_id.as_ref()
                                && !to_cancel_tasks.contains(ptid)
                            {
                                to_cancel_tasks.push(ptid.clone());
                            }
                            if let Some(vtid) = cand.verifier_task_id.as_ref()
                                && !to_cancel_tasks.contains(vtid)
                            {
                                to_cancel_tasks.push(vtid.clone());
                            }
                        }
                    }
                    if let Some(ms) = step.map_state.as_ref() {
                        for item in &ms.items {
                            if matches!(item.state.as_str(), "launching" | "running")
                                && let Some(tid) = item.task_id.as_ref()
                                && !to_cancel_tasks.contains(tid)
                            {
                                to_cancel_tasks.push(tid.clone());
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    } else {
        // Point fixe pour propager `skipped_dependency_failed` et `skipped_condition_not_met`
        // en respectant strictement la condition `when` de chaque étape (aucun blocage).
        loop {
            let snapshots: BTreeMap<String, (String, Option<String>)> = graph
                .steps
                .iter()
                .map(|s| {
                    (
                        s.step_id.clone(),
                        (
                            s.state.clone(),
                            step_dependency_failure_outcome(s).map(str::to_string),
                        ),
                    )
                })
                .collect();
            let mut changed = false;
            for step in &mut graph.steps {
                if step.state != "waiting_dependencies" {
                    continue;
                }
                match step.when {
                    GraphStepCondition::AllSucceeded => {
                        if let Some(bad_dep) = step.depends_on.iter().find(|d| {
                            snapshots.get(*d).is_some_and(|(st, _)| {
                                matches!(
                                    st.as_str(),
                                    "failed" | "cancelled" | "skipped_dependency_failed"
                                )
                            })
                        }) {
                            step.state = "skipped_dependency_failed".into();
                            step.error = Some(format!("dependency_failed:{bad_dep}"));
                            step.finished_at = Some(now);
                            changed = true;
                        } else if !step.depends_on.is_empty()
                            && step.depends_on.iter().all(|d| {
                                snapshots.get(d).is_some_and(|(st, _)| step_is_terminal(st))
                            })
                            && step.depends_on.iter().any(|d| {
                                snapshots
                                    .get(d)
                                    .is_some_and(|(st, _)| st == "skipped_condition_not_met")
                            })
                        {
                            step.state = "skipped_condition_not_met".into();
                            step.error = None;
                            step.finished_at = Some(now);
                            changed = true;
                        }
                    }
                    GraphStepCondition::AnyFailed => {
                        let all_deps_terminal = step
                            .depends_on
                            .iter()
                            .all(|d| snapshots.get(d).is_some_and(|(st, _)| step_is_terminal(st)));
                        if all_deps_terminal {
                            let any_dep_failed = step
                                .depends_on
                                .iter()
                                .any(|d| snapshots.get(d).is_some_and(|(st, _)| st == "failed"));
                            if !any_dep_failed {
                                step.state = "skipped_condition_not_met".into();
                                step.error = None;
                                step.finished_at = Some(now);
                                changed = true;
                            }
                        }
                    }
                    GraphStepCondition::OnOutcome => {
                        let all_deps_terminal = step
                            .depends_on
                            .iter()
                            .all(|d| snapshots.get(d).is_some_and(|(st, _)| step_is_terminal(st)));
                        if all_deps_terminal {
                            let matched = step.depends_on.iter().any(|d| {
                                snapshots.get(d).is_some_and(|(_, outcome)| {
                                    outcome
                                        .as_deref()
                                        .is_some_and(|o| step.when_outcomes.iter().any(|w| w == o))
                                })
                            });
                            if !matched {
                                step.state = "skipped_condition_not_met".into();
                                step.error = None;
                                step.finished_at = Some(now);
                                changed = true;
                            }
                        }
                    }
                }
            }
            if !changed {
                break;
            }
        }
    }

    if graph.steps.iter().all(|s| step_is_terminal(&s.state)) {
        let all_completed_or_unused_fallback = graph
            .steps
            .iter()
            .all(|s| matches!(s.state.as_str(), "completed" | "skipped_condition_not_met"))
            && graph.steps.iter().any(|s| s.state == "completed");
        let any_completed = graph.steps.iter().any(|s| s.state == "completed");
        let all_cancelled = graph.steps.iter().all(|s| s.state == "cancelled");
        graph.state = if all_completed_or_unused_fallback {
            "completed".into()
        } else if all_cancelled {
            "cancelled".into()
        } else if any_completed {
            "partial_failure".into()
        } else {
            "failed".into()
        };
    }

    to_cancel_tasks
}

/// Renvoie les `step_id` en attente dont les dépendances satisfont la condition `when`.
pub(crate) fn ready_waiting_steps(graph: &NativeGraphRecord) -> Vec<String> {
    let by_id: BTreeMap<&str, &NativeGraphStepRecord> = graph
        .steps
        .iter()
        .map(|s| (s.step_id.as_str(), s))
        .collect();
    graph
        .steps
        .iter()
        .filter(|s| {
            if s.state != "waiting_dependencies" {
                return false;
            }
            match s.when {
                GraphStepCondition::AllSucceeded => s.depends_on.iter().all(|d| {
                    by_id
                        .get(d.as_str())
                        .is_some_and(|dep| dep.state == "completed")
                }),
                GraphStepCondition::AnyFailed => {
                    !s.depends_on.is_empty()
                        && s.depends_on.iter().all(|d| {
                            by_id
                                .get(d.as_str())
                                .is_some_and(|dep| step_is_terminal(&dep.state))
                        })
                        && s.depends_on.iter().any(|d| {
                            by_id
                                .get(d.as_str())
                                .is_some_and(|dep| dep.state == "failed")
                        })
                }
                GraphStepCondition::OnOutcome => {
                    !s.depends_on.is_empty()
                        && s.depends_on.iter().all(|d| {
                            by_id
                                .get(d.as_str())
                                .is_some_and(|dep| step_is_terminal(&dep.state))
                        })
                        && s.depends_on.iter().any(|d| {
                            by_id
                                .get(d.as_str())
                                .and_then(|dep| step_dependency_failure_outcome(dep))
                                .is_some_and(|o| s.when_outcomes.iter().any(|w| w == o))
                        })
                }
            }
        })
        .map(|s| s.step_id.clone())
        .collect()
}

pub(crate) fn graph_console_url(graph_id: &str) -> String {
    if let Ok(raw) = std::env::var("BRIDGET_CONSOLE_PUBLIC_URL") {
        let base = raw.trim().trim_end_matches('/');
        if base.starts_with("https://")
            && !base.contains('?')
            && !base.contains('#')
            && base.bytes().all(|b| b > 0x20 && b != 0x7f)
        {
            return format!("{base}/?view=activity&graph={graph_id}");
        }
    }
    let port = std::env::var("BRIDGET_CONSOLE_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .filter(|&p| p > 0)
        .unwrap_or(4747);
    format!("http://127.0.0.1:{port}/?view=activity&graph={graph_id}")
}

pub(crate) fn graph_view(graph: &NativeGraphRecord) -> Value {
    let total = graph.steps.len();
    let completed = graph
        .steps
        .iter()
        .filter(|s| s.state == "completed")
        .count();
    let running = graph
        .steps
        .iter()
        .filter(|s| matches!(s.state.as_str(), "running" | "launching"))
        .count();
    let waiting = graph
        .steps
        .iter()
        .filter(|s| s.state == "waiting_dependencies")
        .count();
    let failed = graph
        .steps
        .iter()
        .filter(|s| matches!(s.state.as_str(), "failed" | "skipped_dependency_failed"))
        .count();
    let skipped_condition_not_met = graph
        .steps
        .iter()
        .filter(|s| s.state == "skipped_condition_not_met")
        .count();
    let fallback_steps_completed = graph
        .steps
        .iter()
        .filter(|s| s.when != GraphStepCondition::AllSucceeded && s.state == "completed")
        .count();
    let fallback_recovered =
        fallback_steps_completed > 0 && graph.steps.iter().any(|s| s.state == "failed");
    let cancelled = graph
        .steps
        .iter()
        .filter(|s| s.state == "cancelled")
        .count();
    let mut gate_runs_total = 0u32;
    let mut gate_failures_total = 0u32;
    let mut gate_saved_verifier_calls_total = 0u32;
    let mut tier_escalated_steps = 0usize;
    let mut stagnation_saved_iterations_total = 0u32;
    let mut map_reused_worker_hits_total = 0u32;
    let mut escalation_candidates_cancelled_total = 0u32;
    for s in &graph.steps {
        if let Some(cs) = s.convergence_state.as_ref() {
            gate_runs_total = gate_runs_total.saturating_add(cs.gate_runs);
            gate_failures_total = gate_failures_total.saturating_add(cs.gate_failures);
            gate_saved_verifier_calls_total =
                gate_saved_verifier_calls_total.saturating_add(cs.gate_saved_verifier_calls);
            if cs.tier_escalated {
                tier_escalated_steps += 1;
            }
            stagnation_saved_iterations_total =
                stagnation_saved_iterations_total.saturating_add(cs.stagnation_saved_iterations);
            escalation_candidates_cancelled_total =
                escalation_candidates_cancelled_total.saturating_add(cs.candidates_cancelled);
        }
        if let Some(ms) = s.map_state.as_ref() {
            map_reused_worker_hits_total =
                map_reused_worker_hits_total.saturating_add(ms.reused_worker_hits);
        }
    }
    let steps: Vec<Value> = graph
        .steps
        .iter()
        .map(|s| {
            json!({
                "step_id": s.step_id,
                "depends_on": s.depends_on,
                "base_from_step": s.base_from_step,
                "when": s.when,
                "when_outcomes": s.when_outcomes,
                "model_tier": s.model_tier,
                "tier": s.delegation.tier,
                "owned_paths": s.owned_paths,
                "merge_from_steps": s.merge_from_steps,
                "git_join_only": s.git_join_only,
                "joined_commit": s.joined_commit,
                "joined_machine_id": s.joined_placement.as_ref().map(|p| &p.machine_id),
                "blackboard_reads": s.blackboard_reads,
                "blackboard_writes": s.blackboard_writes,
                "state": s.state,
                "task_id": s.task_id,
                "error": projected_graph_step_error(s),
                "error_detail": projected_graph_step_detail(s),
                "factual_summary": s.factual_summary,
                "result_excerpt": s.result_excerpt.as_deref().map(|r| truncate_chars(r, STATUS_EXCERPT_CHARS)),
                "convergence": s.convergence_state,
                "map": s.map_state,
                "started_at": s.started_at,
                "finished_at": s.finished_at,
            })
        })
        .collect();
    let next_action = if graph.state == "running" {
        "Graphe pris en charge par Bridget : inutile de lancer une ronde de garde ou du polling. Vous serez réveillé automatiquement à la fin du graphe ou sur échec. Utilisez bridget_graph_status pour un point ponctuel."
    } else {
        "Graphe terminé : consultez le bilan des étapes ci-dessus ou bridget_task_status(task_id) pour le détail complet d'une étape."
    };
    let mut view = json!({
        "version": 1,
        "status": "ok",
        "graph_id": graph.graph_id,
        "console_url": graph_console_url(&graph.graph_id),
        "request_id": graph.request_id,
        "title": graph.title,
        "bridget_build_id": if graph.bridget_build_id.is_empty() { Value::Null } else { json!(graph.bridget_build_id) },
        "state": graph.state,
        "fallback_recovered": fallback_recovered,
        "on_failure": graph.on_failure,
        "notify_policy": graph.notify_policy,
        "budget": graph.budget,
        "budget_usage": graph.budget_usage,
        "blackboard": graph.blackboard,
        "topological_order": graph.topological_order,
        "counts": {
            "total": total,
            "completed": completed,
            "running": running,
            "waiting_dependencies": waiting,
            "failed_or_skipped": failed,
            "skipped_condition_not_met": skipped_condition_not_met,
            "fallback_steps_completed": fallback_steps_completed,
            "cancelled": cancelled,
        },
        "metrics_summary": {
            "gate_runs": gate_runs_total,
            "gate_failures": gate_failures_total,
            "gate_saved_verifier_calls": gate_saved_verifier_calls_total,
            "tier_escalated_steps": tier_escalated_steps,
            "stagnation_saved_iterations": stagnation_saved_iterations_total,
            "map_reused_worker_hits": map_reused_worker_hits_total,
            "escalation_candidates_cancelled": escalation_candidates_cancelled_total,
        },
        "steps": steps,
        "notice_sent": graph.notice_sent,
        "created_at": graph.created_at,
        "updated_at": graph.updated_at,
        "next_action": next_action,
    });
    if let Some(ref handoff) = graph.on_complete_handoff {
        view["on_complete_handoff"] = json!(handoff);
    }
    if let Some(ref receipt) = graph.handoff_receipt {
        view["handoff_receipt"] = json!(receipt);
    }
    if let Some(ref land) = graph.on_approve_land {
        view["on_approve_land"] = json!(land);
    }
    if let Some(ref lr) = graph.land_receipt {
        view["land_receipt"] = lr.clone();
    }
    if let Some(ref rref) = graph.roadmap_ref {
        view["roadmap_ref"] = json!(rref);
    }
    view
}

fn graph_failure(code: &str, message: &str) -> Value {
    let next_action = match code {
        "graph_not_found" => {
            "Vérifiez l’identifiant du graphe. Pour une consultation par MCP, utilisez le fil propriétaire ou demandez-lui le statut du graphe existant."
        }
        "task_not_found" | "not_found" => {
            "Vérifiez l’identifiant et le type de l’élément recherché dans Activité & Graphes."
        }
        _ => {
            "Appliquez l'action indiquée dans message (déclaration des étapes, dépendances, catalogue ou placement), puis soumettez de nouveau le graphe. Rien n'a été lancé ; les autres travaux autorisés suivent leur propre état."
        }
    };
    graph_failure_with_action(code, message, next_action)
}

fn graph_failure_with_action(code: &str, message: &str, next_action: &str) -> Value {
    json!({
        "version": 1,
        "status": "refused",
        "code": code,
        "scope": "this_request",
        "message": message,
        "next_action": next_action,
        "detail": {
            "message": message,
            "scope": "this_request",
            "next_action": next_action,
        },
    })
}

const GRAPH_OWNER_ACCESS_NEXT_ACTION: &str = "Rétablissez le rattachement du fil propriétaire, puis reprenez avec le même identifiant de graphe.";

fn graph_terminal_notice_intent(state: &str) -> Option<bridget_core::MessageIntent> {
    if state == "cancelled" {
        Some(bridget_core::MessageIntent::StoreOnly)
    } else {
        None
    }
}

fn format_graph_summary_message(graph: &NativeGraphRecord) -> String {
    let title = graph
        .title
        .as_deref()
        .filter(|t| !t.trim().is_empty())
        .unwrap_or(&graph.request_id);
    let fallback_recovered = graph
        .steps
        .iter()
        .any(|s| s.when != GraphStepCondition::AllSucceeded && s.state == "completed")
        && graph.steps.iter().any(|s| s.state == "failed");
    let mut out = format!(
        "Graphe Bridget `{}` ({}) terminé — état : `{}`{}.\n",
        title,
        graph.graph_id,
        graph.state,
        if fallback_recovered {
            " (repli réussi)"
        } else {
            ""
        }
    );
    for step in &graph.steps {
        out.push_str(&format!("- `{}` : {}", step.step_id, step.state));
        if let Some(tid) = step.task_id.as_deref() {
            out.push_str(&format!(" (task_id={tid})"));
        }
        if let Some(commit) = step.factual_summary.as_ref().and_then(|v| {
            extract_commit_from_factual_summary(v)
                .or_else(|| v.get("commit").and_then(Value::as_str))
        }) {
            out.push_str(&format!(" · commit={commit}"));
        }
        if let Some(cs) = step.convergence_state.as_ref() {
            let outcome = cs.outcome.as_deref().unwrap_or(cs.phase.as_str());
            out.push_str(&format!(
                " · convergence={outcome} ({}/{})",
                cs.current_iteration, cs.max_iterations
            ));
            if cs.gate_runs > 0 {
                out.push_str(&format!(
                    " · gate={}/{} (verif_epargnees={})",
                    cs.gate_runs.saturating_sub(cs.gate_failures),
                    cs.gate_runs,
                    cs.gate_saved_verifier_calls
                ));
            }
            if cs.tier_escalated {
                out.push_str(" · escalade_modele=palier1");
            }
            if !cs.escalation_candidates.is_empty() {
                let winner = cs
                    .winning_candidate_id
                    .map(|id| format!("#{}", id.saturating_add(1)))
                    .unwrap_or_else(|| "aucun".into());
                out.push_str(&format!(
                    " · best_of_n={}/{} (gagnant={winner}, annules={})",
                    cs.escalation_candidates.len(),
                    cs.escalation_candidates.len(),
                    cs.candidates_cancelled
                ));
            }
        }
        if let Some(ms) = step.map_state.as_ref() {
            let done = ms.items.iter().filter(|i| i.state == "completed").count();
            out.push_str(&format!(
                " · map={done}/{} (workers_reutilises={})",
                ms.items.len(),
                ms.reused_worker_hits
            ));
        }
        if let Some(err) = projected_graph_step_error(step) {
            out.push_str(&format!(" · erreur={err}"));
        }
        out.push('\n');
    }
    if let Some(ref receipt) = graph.handoff_receipt {
        out.push_str(&format!(
            "Passation spécialiste (`{}`) : {}",
            receipt.role_id, receipt.status
        ));
        if let Some(ref agent) = receipt.specialist_agent_id {
            out.push_str(&format!(" · agent={agent}"));
        }
        if let Some(ref reason) = receipt.reason {
            out.push_str(&format!(" · motif={reason}"));
        }
        out.push('\n');
    }
    out.push_str(&format!(
        "Consultez `bridget_graph_status(graph_id=\"{}\")` ou `bridget_task_status(task_id)` pour le détail complet.",
        graph.graph_id
    ));
    out
}

fn format_graph_handoff_message(
    graph: &NativeGraphRecord,
    handoff: &GraphSpecialistHandoff,
) -> String {
    let title = graph
        .title
        .as_deref()
        .filter(|t| !t.trim().is_empty())
        .unwrap_or(&graph.request_id);
    let mut out = format!(
        "[Bridget : passation automatique fin de graphe]\nGraphe : `{}` ({}) · état : `{}` · rôle cible : `{}`\n",
        title, graph.graph_id, graph.state, handoff.role_id
    );
    if let Some(ref custom) = handoff.message {
        out.push_str("\nConsigne du chef d'orchestre :\n");
        out.push_str(custom.trim());
        out.push('\n');
    }
    out.push_str("\nBilan des étapes :\n");
    for step in &graph.steps {
        out.push_str(&format!("- `{}` : {}", step.step_id, step.state));
        if handoff.include_commits
            && let Some(commit) = step.factual_summary.as_ref().and_then(|v| {
                extract_commit_from_factual_summary(v)
                    .or_else(|| v.get("commit").and_then(Value::as_str))
            })
        {
            out.push_str(&format!(" · commit={commit}"));
        }
        if let Some(cs) = step.convergence_state.as_ref() {
            let outcome = cs.outcome.as_deref().unwrap_or(cs.phase.as_str());
            out.push_str(&format!(
                " · convergence={outcome} ({}/{})",
                cs.current_iteration, cs.max_iterations
            ));
        }
        if let Some(err) = projected_graph_step_error(step) {
            out.push_str(&format!(" · erreur={err}"));
        }
        out.push('\n');
    }
    if handoff.include_blackboard && !graph.blackboard.is_empty() {
        out.push_str("\nTableau noir (blackboard) :\n");
        for (k, entry) in &graph.blackboard {
            let encoded = serde_json::to_string(&entry.value).unwrap_or_default();
            let preview = if encoded.len() > 256 {
                let mut end = 256;
                while end > 0 && !encoded.is_char_boundary(end) {
                    end -= 1;
                }
                format!("{}...", &encoded[..end])
            } else {
                encoded
            };
            out.push_str(&format!(
                "- `{k}` ({}) : {preview}\n",
                entry.updated_by_step
            ));
        }
    }
    out
}

/// Exécute au plus une fois la passation automatique en fin de graphe vers un spécialiste
/// persistant résolu par `role_id`, puis persiste le reçu factuel sur `graph.handoff_receipt`.
fn maybe_dispatch_graph_handoff(
    st: &mut DaemonState,
    graph: &mut NativeGraphRecord,
    now: i64,
    controls: &mut Vec<DeferredControl>,
) -> bool {
    if graph.state == "running" || graph.handoff_receipt.is_some() {
        return false;
    }
    let Some(handoff) = graph.on_complete_handoff.clone() else {
        return false;
    };
    if !handoff.on_states.iter().any(|s| s == &graph.state) {
        graph.handoff_receipt = Some(NativeGraphHandoffReceipt {
            role_id: handoff.role_id,
            status: "skipped_state".into(),
            specialist_agent_id: None,
            message_id: None,
            reason: Some(format!("graph_state={}", graph.state)),
            recorded_at: now,
        });
        return true;
    }
    let project_hint = handoff.project_id.as_deref().or_else(|| {
        graph.communication_project.as_ref().and_then(|p| {
            std::path::Path::new(&p.root)
                .file_name()
                .and_then(|n| n.to_str())
        })
    });
    let resolved = super::specialist_requests::resolve_live_specialist_for_role(
        st,
        &handoff.role_id,
        project_hint,
    )
    .or_else(|err| {
        if project_hint.is_some() && matches!(err, "role_not_found" | "role_scope_denied") {
            super::specialist_requests::resolve_live_specialist_for_role(st, &handoff.role_id, None)
        } else {
            Err(err)
        }
    });
    match resolved {
        Ok(specialist_agent_id) => {
            let msg_id = format!("native-graph-handoff-{}", graph.graph_id);
            let mut msg = bridget_core::BridgetMessage::new(
                &graph.owner,
                &specialist_agent_id,
                format_graph_handoff_message(graph, &handoff),
            );
            msg.id = msg_id.clone();
            msg.reply = false;
            msg.intent = Some(bridget_core::MessageIntent::TriggerTurn);
            msg.origin = Some(bridget_core::MessageOrigin::System);
            let outcome = super::native_delegation::send_as(
                st,
                &graph.owner,
                &graph.owner_instance,
                &graph.graph_id,
                msg,
                now,
                controls,
            );
            if matches!(
                outcome,
                DaemonToWrapper::IdempotencyResult {
                    issue: IdempotencyIssue::Accepted { .. }
                        | IdempotencyIssue::OutcomeUnknown { .. },
                    ..
                }
            ) {
                graph.handoff_receipt = Some(NativeGraphHandoffReceipt {
                    role_id: handoff.role_id,
                    status: "delivered".into(),
                    specialist_agent_id: Some(specialist_agent_id),
                    message_id: Some(msg_id),
                    reason: None,
                    recorded_at: now,
                });
            } else {
                let reason = match outcome {
                    DaemonToWrapper::Nack { reason, .. } => reason,
                    DaemonToWrapper::IdempotencyResult {
                        issue: IdempotencyIssue::Rejected { reason, .. },
                        ..
                    } => reason,
                    _ => "handoff_delivery_refused".into(),
                };
                graph.handoff_receipt = Some(NativeGraphHandoffReceipt {
                    role_id: handoff.role_id,
                    status: "refused".into(),
                    specialist_agent_id: Some(specialist_agent_id),
                    message_id: None,
                    reason: Some(reason),
                    recorded_at: now,
                });
            }
            true
        }
        Err(reason) => {
            graph.handoff_receipt = Some(NativeGraphHandoffReceipt {
                role_id: handoff.role_id,
                status: "refused".into(),
                specialist_agent_id: None,
                message_id: None,
                reason: Some(reason.into()),
                recorded_at: now,
            });
            true
        }
    }
}

/// Soumission d'un nouveau graphe de missions (`bridget_delegate_graph`).
pub(super) fn handle_submit(
    conn: &str,
    request: DelegateGraphRequest,
    fact: Option<ProviderPermissions>,
    thread: Option<&str>,
    permission_proof: Option<&bridget_transport::protocol::NativePermissionProof>,
    state: &Arc<Mutex<DaemonState>>,
    peer: Option<&UnixStream>,
) -> Value {
    let topological_order = match validate_and_order_graph(&request) {
        Ok(order) => order,
        Err((code, msg)) => return graph_failure(&code, &msg),
    };
    let canonical = match serde_json::to_vec(&request) {
        Ok(bytes) => bytes,
        Err(error) => return graph_failure("graph_invalid", &error.to_string()),
    };

    let now = unix_timestamp();
    let (mut graph, root_indices, root_launch_keys) = {
        let mut st = state.lock().recover_poison();
        if let Err(code) = super::native_delegation::recheck_attested_thread_pub(&st, conn, thread)
        {
            return graph_failure(&code, "Attestation du fil parent indisponible.");
        }
        let Some((owner, instance)) = live_connection_identity(&st, conn) else {
            return graph_failure(
                "identity_unavailable",
                "Identité de connexion parent indisponible pour soumettre le graphe.",
            );
        };
        let attested = match super::native_delegation::parent_fact_pub(
            &st,
            &owner,
            &instance,
            Some(&request.request_id),
            fact.as_ref(),
        ) {
            Ok(Some(perms)) => perms,
            Ok(None) => {
                return graph_failure(
                    "permission_attestation_unavailable",
                    "Permissions attestées du parent introuvables.",
                );
            }
            Err(code) => return graph_failure(&code, &format!("Refus d'autorisation : {code}")),
        };
        if request
            .steps
            .iter()
            .any(|s| s.convergence.as_ref().is_some_and(|c| c.gate.is_some()))
            && !crate::native_permissions::permits_command_execution(
                &attested.provider_policy,
                true,
            )
        {
            return graph_failure(
                "permission_not_inherited",
                "convergence.gate exige un parent attesté autorisé à exécuter des commandes en posture development (refusé en lecture seule / discovery).",
            );
        }
        if let Ok(Some(existing)) = st
            .delegation_store
            .graph_by_owner_request(&owner, &request.request_id)
        {
            if existing.canonical != canonical {
                return graph_failure(
                    "envelope_mismatch",
                    "Cette request_id appartient déjà à un graphe de paramètres différents.",
                );
            }
            return submission_view(&existing, None);
        }

        // Pré-contrôle statique du catalogue et de allowed_agent_types sur les producteurs
        // (hors model_tier dynamique) et surtout sur chaque convergence.verify avant de lancer
        // quoi que ce soit, pour éviter qu'un producteur travaille puis échoue en vérification.
        let (settings, from_file, _) = crate::instance_settings::settings_snapshot_nonblocking();
        for s in &request.steps {
            let producer = effective_producer(s);
            for (field, delegation) in std::iter::once(("delegation", &producer)).chain(
                s.convergence
                    .as_ref()
                    .map(|conv| ("convergence.verify", &conv.verify)),
            ) {
                if super::native_delegation::gemini_class_s_confirmation_required(
                    delegation, &settings, from_file,
                ) {
                    return graph_failure(
                        "tier_confirmation_required",
                        &format!(
                            "Étape '{}' ({field}). {}",
                            s.step_id,
                            super::native_delegation::GEMINI_CLASS_S_REASON
                        ),
                    );
                }
            }
            if s.model_tier.is_none()
                && let Err((code, msg)) = super::native_delegation::preflight_auto_delegate_static(
                    &st.registry,
                    &st.host,
                    &producer,
                )
            {
                return graph_failure(
                    &code,
                    &format!(
                        "Pré-contrôle refusé sur l'étape '{}' (delegation) : {msg}",
                        s.step_id
                    ),
                );
            }
            if let Some(conv) = &s.convergence {
                if let Err((code, msg)) = super::native_delegation::preflight_auto_delegate_static(
                    &st.registry,
                    &st.host,
                    &conv.verify,
                ) {
                    return graph_failure(
                        &code,
                        &format!(
                            "Pré-contrôle refusé sur l'étape '{}' (convergence.verify) : {msg}",
                            s.step_id
                        ),
                    );
                }
                // Le vérificateur relit le commit là où il est produit : refuser dès
                // maintenant plutôt qu'après le travail du producteur.
                let placement_check = if s.git_join_only {
                    // La jonction est exécutée par StepGitJoin sur le coordinateur.
                    // La machine des lots ne prédit pas celle du vérificateur.
                    verify_join_precheck(
                        &st.registry,
                        &st.host,
                        super::origin_proof::host_for_owner(&st, &owner)
                            .ok()
                            .as_deref(),
                        &producer,
                        &conv.verify,
                    )
                } else {
                    verify_machine_precheck(&st.registry, &st.host, &producer, &conv.verify)
                };
                if let Err(msg) = placement_check {
                    return graph_failure(
                        "convergence_verify_machine_unavailable",
                        &format!(
                            "Pré-contrôle refusé sur l'étape '{}' (convergence.verify) : {msg}",
                            s.step_id
                        ),
                    );
                }
            }
        }

        if let Some(ref rref) = request.roadmap_ref
            && let Err(msg) = rref.validate()
        {
            return graph_failure("invalid_roadmap_ref", msg);
        }
        for s in &request.steps {
            if let Some(ref rref) = s.roadmap_ref
                && let Err(msg) = rref.validate()
            {
                return graph_failure("invalid_roadmap_ref", msg);
            }
            if let Some(ref rref) = s.delegation.roadmap_ref
                && let Err(msg) = rref.validate()
            {
                return graph_failure("invalid_roadmap_ref", msg);
            }
        }

        let steps: Vec<NativeGraphStepRecord> = request
            .steps
            .iter()
            .map(|s| {
                let mut delegation = effective_producer(s);
                if delegation.roadmap_ref.is_none() {
                    delegation.roadmap_ref = s
                        .roadmap_ref
                        .clone()
                        .or_else(|| request.roadmap_ref.clone());
                }
                pin_worktree_base_ref(&mut delegation);
                delegation.request_id = if s.convergence.is_some() {
                    convergence_step_request_id(&request.request_id, &s.step_id, 0, 1, "produce")
                } else {
                    step_request_id(&request.request_id, &s.step_id, &delegation.request_id)
                };
                if s.convergence.is_some() {
                    ensure_convergence_producer_keep_alive(&mut delegation);
                }
                let mut convergence = s.convergence.clone();
                if let Some(conv) = convergence.as_mut() {
                    pin_worktree_base_ref(&mut conv.verify);
                }
                let convergence_state =
                    s.convergence
                        .as_ref()
                        .map(|conv| NativeGraphConvergenceState {
                            current_iteration: 1,
                            max_iterations: conv.max_iterations,
                            total_max_iterations: conv.max_iterations,
                            stop_on_stagnation: conv.stop_on_stagnation,
                            phase: "waiting".into(),
                            escalation_tier: 0,
                            tier_escalated: false,
                            escalated_from_reason: None,
                            producer_task_id: None,
                            prior_producer_task_ids: Vec::new(),
                            producer_expected_round: 1,
                            verifier_task_id: None,
                            last_producer_commit: None,
                            last_blocking_fingerprint: None,
                            seen_commits: Vec::new(),
                            seen_blocking_fingerprints: Vec::new(),
                            gate_runs: 0,
                            gate_failures: 0,
                            gate_saved_verifier_calls: 0,
                            stagnation_saved_iterations: 0,
                            metrics_recorded: false,
                            outcome: None,
                            iterations: Vec::new(),
                            escalation_candidates: Vec::new(),
                            winning_candidate_id: None,
                            candidates_cancelled: 0,
                            verifier_start_retries: 0,
                            verifier_capacity_waits: 0,
                            verifier_retry_after: None,
                            verifier_exhausted_families: Vec::new(),
                            gate_transient_retries: 0,
                            gate_retry_after: None,
                            pre_verify_completed_iteration: 0,
                            pre_verify_active: false,
                        });
                let is_root = s.depends_on.is_empty() && s.when == GraphStepCondition::AllSucceeded;
                let origin_base_commit =
                    if s.base_from_step.is_none() && s.merge_from_steps.is_empty() {
                        step_origin_base_commit(&delegation)
                    } else {
                        None
                    };
                NativeGraphStepRecord {
                    step_id: s.step_id.clone(),
                    depends_on: s.depends_on.clone(),
                    base_from_step: s.base_from_step.clone(),
                    origin_base_commit,
                    pass_dependency_results: s.pass_dependency_results,
                    when: s.when,
                    when_outcomes: s.when_outcomes.clone(),
                    model_tier: s.model_tier,
                    owned_paths: s.owned_paths.clone(),
                    merge_from_steps: s.merge_from_steps.clone(),
                    git_join_only: s.git_join_only,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: s.blackboard_reads.clone(),
                    blackboard_writes: s.blackboard_writes.clone(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation,
                    convergence,
                    convergence_state,
                    map: s.map.clone(),
                    map_state: None,
                    // Les racines sont marquées `launching` avant de relâcher le verrou afin que
                    // `tick` ne puisse jamais les lancer en double ni écraser `budget_usage`.
                    state: if is_root {
                        "launching".into()
                    } else {
                        "waiting_dependencies".into()
                    },
                    task_id: None,
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: None,
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                }
            })
            .collect();
        let root_indices: Vec<usize> = steps
            .iter()
            .enumerate()
            .filter_map(|(i, s)| {
                (s.depends_on.is_empty() && s.when == GraphStepCondition::AllSucceeded).then_some(i)
            })
            .collect();
        let graph = NativeGraphRecord {
            graph_id: format!("graph-{}", uuid::Uuid::new_v4().simple()),
            owner: owner.clone(),
            owner_instance: instance,
            request_id: request.request_id.clone(),
            title: request.title.clone(),
            roadmap_ref: request.roadmap_ref.clone(),
            bridget_build_id: crate::build_info::BUILD_ID.to_string(),
            on_failure: request.on_failure,
            notify_policy: request.notify_policy,
            budget: request.budget.clone(),
            budget_usage: NativeGraphBudgetUsage::default(),
            on_complete_handoff: request.on_complete_handoff.clone(),
            handoff_receipt: None,
            on_approve_land: request.on_approve_land.clone(),
            land_receipt: None,
            blackboard: BTreeMap::new(),
            state: "running".into(),
            topological_order,
            steps,
            attested_permissions: Some(attested),
            parent_thread: thread.map(str::to_owned),
            communication_project: agent_communication_project(&st, &owner),
            notice_sent: false,
            canonical,
            created_at: now,
            updated_at: now,
        };
        let mut root_launch_keys = Vec::new();
        for &idx in &root_indices {
            let key = format!("{}:{}:start:1", graph.graph_id, graph.steps[idx].step_id);
            st.graph_launching_steps.insert(key.clone());
            root_launch_keys.push(key);
        }
        if let Err(error) = st.delegation_store.save_graph(&graph) {
            for key in &root_launch_keys {
                st.graph_launching_steps.remove(key);
            }
            return graph_failure("graph_store_unavailable", &error);
        }
        (graph, root_indices, root_launch_keys)
    };
    let _root_guards: Vec<LaunchKeyGuard> = root_launch_keys
        .into_iter()
        .map(|key| LaunchKeyGuard {
            state: Arc::clone(state),
            key,
        })
        .collect();

    // Admettre immédiatement les étapes racines (sans dépendance) sur la connexion vivante.
    // Chaque résultat est appliqué sur le graphe relu sous verrou afin de ne jamais écraser
    // une annulation ou une transition concurrente de `tick`.
    let graph_id = graph.graph_id.clone();
    let suppress_step_notices = graph.notify_policy == GraphNotifyPolicy::OnGraphDoneOrFailure;
    for idx in root_indices {
        if let Some(map_spec) = graph.steps[idx].map.clone() {
            let st = state.lock().recover_poison();
            if let Ok(Some(mut current)) = st.delegation_store.get_graph(&graph_id)
                && current.state == "running"
                && current.steps[idx].state == "launching"
            {
                resolve_graph_step_tier_or_pin(
                    &st,
                    current.steps[idx].model_tier,
                    &mut current.steps[idx].delegation,
                );
                let (base_task, bb_reads) = build_enriched_step_task(
                    &current.steps[idx],
                    &current.steps,
                    &current.blackboard,
                );
                let now_map = unix_timestamp();
                current.steps[idx].delegation.task = base_task;
                current.steps[idx].blackboard_reads_injected = bb_reads;
                current.steps[idx].map_state = Some(init_map_state(&map_spec));
                current.steps[idx].state = "running".into();
                current.steps[idx].started_at = Some(now_map);
                current.updated_at = now_map;
                persist_graph_with_pending_metrics(&st, &mut current, now_map);
                graph = current;
            }
            continue;
        }
        let (step_id, step_delegation, budget_err) = {
            let st = state.lock().recover_poison();
            let Ok(Some(mut current)) = st.delegation_store.get_graph(&graph_id) else {
                break;
            };
            if current.state != "running" || current.steps[idx].state != "launching" {
                graph = current;
                continue;
            }
            let mut del = current.steps[idx].delegation.clone();
            resolve_graph_step_tier_or_pin(&st, current.steps[idx].model_tier, &mut del);
            let is_frontier = step_is_frontier_launch(current.steps[idx].model_tier, 0, &del);
            let now_check = unix_timestamp();
            if let Err(reason) = check_graph_budget(&current, is_frontier, now_check) {
                fail_step_budget_exhausted(&mut current, idx, reason, now_check);
                let _ = propagate_graph_state(&mut current, now_check);
                current.updated_at = now_check;
                persist_graph_with_pending_metrics(&st, &mut current, now_check);
                graph = current;
                (String::new(), del, Some(reason))
            } else {
                consume_graph_budget(&mut current, is_frontier);
                let (task_text, bb_reads) = build_enriched_step_task(
                    &current.steps[idx],
                    &current.steps,
                    &current.blackboard,
                );
                del.task = task_text;
                current.steps[idx].blackboard_reads_injected = bb_reads;
                current.steps[idx].delegation.engine = del.engine.clone();
                current.steps[idx].delegation.model = del.model.clone();
                current.steps[idx].delegation.effort = del.effort.clone();
                current.updated_at = now_check;
                persist_graph_with_pending_metrics(&st, &mut current, now_check);
                let sid = current.steps[idx].step_id.clone();
                graph = current;
                (sid, del, None)
            }
        };
        if budget_err.is_some() {
            continue;
        }
        let (response, _) = admit_graph_delegation_with_retry(
            conn,
            step_delegation,
            fact.clone(),
            thread,
            permission_proof,
            state,
            peer,
            None,
            false,
        );
        let (to_cancel, orphan_tid) = {
            let st = state.lock().recover_poison();
            if let Ok(Some(mut current)) = st.delegation_store.get_graph(&graph_id)
                && current.state == "running"
                && current.steps[idx].state == "launching"
            {
                let now = unix_timestamp();
                apply_admission_response_locked(
                    &mut current,
                    idx,
                    &step_id,
                    response,
                    suppress_step_notices,
                    &st,
                    now,
                );
                let to_cancel = propagate_graph_state(&mut current, now);
                current.updated_at = now;
                persist_graph_with_pending_metrics(&st, &mut current, now);
                graph = current;
                (to_cancel, None)
            } else {
                let orphan = match response {
                    DaemonToWrapper::NativeDelegationResult { result }
                        if result["status"] != "refused" =>
                    {
                        result["task_id"].as_str().map(str::to_owned)
                    }
                    _ => None,
                };
                (Vec::new(), orphan)
            }
        };
        if let Some(tid) = orphan_tid {
            let _ = cancel_task_for_graph(&graph, &tid, state);
        }
        for task_id in to_cancel {
            let _ = cancel_task_for_graph(&graph, &task_id, state);
        }
    }

    let (final_graph, hint) = {
        let st = state.lock().recover_poison();
        let fg = st
            .delegation_store
            .get_graph(&graph_id)
            .ok()
            .flatten()
            .unwrap_or(graph);
        let hint = build_graph_orchestration_hint(&st, &fg);
        (fg, hint)
    };
    submission_view(&final_graph, hint)
}

// Le rapprochement des consignes ne doit pas alourdir chaque lecture du statut.
fn submission_view(graph: &NativeGraphRecord, fallback: Option<Value>) -> Value {
    let mut view = graph_view(graph);
    if let Some(hint) = map_hint::within(graph).or(fallback) {
        view["orchestration_hint"] = hint;
    }
    view
}

pub(crate) fn build_graph_orchestration_hint(
    st: &DaemonState,
    graph: &NativeGraphRecord,
) -> Option<Value> {
    for step in &graph.steps {
        if step.git_join_only
            && let Some(verify) = step.convergence.as_ref().map(|c| &c.verify)
            && let Some(machine) = strict_producer_machine(verify)
            && machine != st.host
        {
            return Some(json!({
                "kind": "join_verifier_placement",
                "step_id": step.step_id,
                "advice": format!("La jonction Git se fait sur {}. Le vérificateur reste imposé sur {machine}. Avant de compter sur la vérification, contrôlez que la source du parent peut fournir le commit de jonction. Le placement des lots ne garantit pas sa présence sur {machine}.",st.host)
            }));
        }
    }
    if graph.steps.len() == 1 {
        let active = st.delegation_store.active_graphs().unwrap_or_default();
        if let Some(hint) = map_hint::across(graph, &active) {
            return Some(hint);
        }
        let other_single_active = active
            .into_iter()
            .filter(|g| {
                g.state == "running"
                    && g.graph_id != graph.graph_id
                    && g.owner == graph.owner
                    && g.steps.len() == 1
            })
            .count();
        if other_single_active >= 1 {
            let total = other_single_active + 1;
            return Some(json!({
                "kind": "bundle_parallel_single_step_graphs",
                "active_single_step_graphs": total,
                "advice": format!(
                    "Vous avez {total} graphes à une étape en parallèle. Pour le prochain lot indépendant, utilisez un seul bridget_delegate_graph avec plusieurs étapes racines et des périmètres distincts. Pour réunir leurs commits, ajoutez une étape avec depends_on, merge_from_steps et git_join_only. Ne relancez pas les travaux en cours."
                ),
            }));
        }
    }
    let uses_tier_or_map = graph.steps.iter().any(|s| {
        s.model_tier.is_some()
            || s.delegation.tier.is_some()
            || s.delegation.pin.is_some()
            || s.map_state.is_some()
            || !s.merge_from_steps.is_empty()
    });
    let pins_raw_model = graph
        .steps
        .iter()
        .any(|s| s.delegation.model.as_deref().is_some_and(|m| !m.is_empty()));
    if !uses_tier_or_map && pins_raw_model {
        return Some(json!({
            "kind": "prefer_tier_over_hardcoded_model",
            "advice": "Conseil routage : passez tier: 'S' | 'A' | 'B' | 'C' sur l'etape (ou dans delegation) plutot qu'un model fige pour laisser Bridget arbitrer le meilleur compte chaud avec marge de forfait ; utilisez pin: {'model': '...', 'reason': '...'} uniquement lorsqu'un modele precis est requis.",
        }));
    }
    None
}

pub(crate) fn build_standalone_burst_orchestration_hint(
    st: &DaemonState,
    owner: &str,
    new_task_id: &str,
) -> Option<Value> {
    if owner.is_empty() || new_task_id.is_empty() {
        return None;
    }
    let active = st
        .delegation_store
        .list_standalone_tasks("active", 32)
        .unwrap_or_default();
    if let Some(hint) = map_hint::standalone(&active, owner, new_task_id) {
        return Some(hint);
    }
    let other_active = active
        .iter()
        .filter(|t| t.owner == owner && t.task_id != new_task_id)
        .count();
    if other_active >= 1 {
        let total = other_active + 1;
        return Some(json!({
            "kind": "bundle_parallel_delegations_into_graph",
            "active_standalone_tasks": total,
            "advice": format!(
                    "Vous avez {total} missions isolées en parallèle. Pour le prochain lot indépendant, utilisez un seul bridget_delegate_graph avec plusieurs étapes racines et des périmètres distincts. Ne relancez pas les travaux en cours."
            ),
        }));
    }
    None
}

struct LaunchKeyGuard {
    state: Arc<Mutex<DaemonState>>,
    key: String,
}

impl Drop for LaunchKeyGuard {
    fn drop(&mut self) {
        let mut st = self.state.lock().recover_poison();
        st.graph_launching_steps.remove(&self.key);
    }
}

/// Instancie `LaunchKeyGuard` AVANT `thread::Builder::spawn` afin qu'un échec
/// de création de thread (ex. `EAGAIN` / `ENOMEM`) libère immédiatement la clé
/// dans `graph_launching_steps` au drop de la closure au lieu de la fuir à vie.
fn spawn_graph_launch_thread<F>(
    state: &Arc<Mutex<DaemonState>>,
    launch_key: String,
    thread_name: String,
    job: F,
) where
    F: FnOnce() + Send + 'static,
{
    let key_guard = LaunchKeyGuard {
        state: Arc::clone(state),
        key: launch_key.clone(),
    };
    if let Err(err) = thread::Builder::new()
        .name(thread_name.clone())
        .spawn(move || {
            let _key_guard = key_guard;
            job();
        })
    {
        warn!(
            "échec de création du thread de lancement de graphe (thread={thread_name}, launch_key={launch_key}) : {err}"
        );
    }
}

/// Récupère les étapes (racines ou dépendantes) restées figées en `launching` sans
/// clé active dans `graph_launching_steps` (ex. redémarrage du démon pendant `create_graph`
/// ou `StepStart`) en les replaçant en `waiting_dependencies` pour reprise/adoption immédiate.
fn recover_orphaned_launching_steps(
    graph: &mut NativeGraphRecord,
    launching_steps: &HashSet<String>,
) -> bool {
    let mut recovered = false;
    for step in &mut graph.steps {
        if step.state == "launching" && step.task_id.is_none() && step.map_state.is_none() {
            let launch_key = format!("{}:{}:start:1", graph.graph_id, step.step_id);
            if !launching_steps.contains(&launch_key) {
                step.state = "waiting_dependencies".into();
                recovered = true;
            }
        }
    }
    recovered
}

fn adopt_step_start_task_locked(
    graph: &mut NativeGraphRecord,
    idx: usize,
    step_id: &str,
    task_id: &str,
    suppress_step_notices: bool,
    st: &DaemonState,
    now: i64,
) {
    graph.steps[idx].state = "running".into();
    graph.steps[idx].task_id = Some(task_id.to_string());
    graph.steps[idx].started_at.get_or_insert(now);
    let prod_engine = graph.steps[idx].delegation.engine.clone();
    let prod_model = graph.steps[idx].delegation.model.clone();
    if let Some(cs) = graph.steps[idx].convergence_state.as_mut() {
        cs.phase = "producing".into();
        cs.producer_task_id = Some(task_id.to_string());
        cs.producer_expected_round = 1;
        let needs_push = cs
            .iterations
            .last()
            .is_none_or(|it| it.iteration != cs.current_iteration || it.tier != cs.escalation_tier);
        if needs_push {
            cs.iterations.push(NativeGraphConvergenceIteration {
                iteration: cs.current_iteration,
                tier: cs.escalation_tier,
                producer_task_id: Some(task_id.to_string()),
                producer_round: 1,
                producer_commit: None,
                producer_engine: prod_engine,
                producer_model: prod_model,
                gate_passed: None,
                gate_exit_code: None,
                gate_timed_out: false,
                gate_duration_ms: None,
                gate_output_excerpt: None,
                verifier_task_id: None,
                verifier_engine: None,
                verifier_model: None,
                verifier_orthogonal: None,
                verdict: None,
                reason: None,
                blocking_points: Vec::new(),
                blocking_fingerprint: None,
                started_at: Some(now),
                finished_at: None,
            });
        } else if let Some(iter_rec) = cs.iterations.last_mut() {
            iter_rec.producer_task_id = Some(task_id.to_string());
        }
    }
    let _ = st.delegation_store.bind_graph_step_task(
        task_id,
        &graph.graph_id,
        step_id,
        suppress_step_notices,
    );
}

fn adopt_convergence_next_produce_task_locked(
    graph: &mut NativeGraphRecord,
    idx: usize,
    step_id: &str,
    tier: u8,
    iteration: u8,
    new_tid: &str,
    suppress_step_notices: bool,
    st: &DaemonState,
    now: i64,
) {
    graph.steps[idx].task_id = Some(new_tid.to_string());
    let prod_engine = graph.steps[idx]
        .convergence
        .as_ref()
        .and_then(|c| c.escalation.as_ref())
        .filter(|_| tier > 0)
        .and_then(|e| e.engine.clone())
        .or_else(|| graph.steps[idx].delegation.engine.clone());
    let prod_model = graph.steps[idx]
        .convergence
        .as_ref()
        .and_then(|c| c.escalation.as_ref())
        .filter(|_| tier > 0)
        .and_then(|e| e.model.clone())
        .or_else(|| graph.steps[idx].delegation.model.clone());
    if let Some(cs) = graph.steps[idx].convergence_state.as_mut() {
        cs.phase = "producing".into();
        cs.producer_task_id = Some(new_tid.to_string());
        cs.producer_expected_round = 1;
        cs.verifier_task_id = None;
        let needs_push = cs
            .iterations
            .last()
            .is_none_or(|it| it.iteration != iteration || it.tier != cs.escalation_tier);
        if needs_push {
            cs.iterations.push(NativeGraphConvergenceIteration {
                iteration,
                tier: cs.escalation_tier,
                producer_task_id: Some(new_tid.to_string()),
                producer_round: 1,
                producer_commit: None,
                producer_engine: prod_engine,
                producer_model: prod_model,
                gate_passed: None,
                gate_exit_code: None,
                gate_timed_out: false,
                gate_duration_ms: None,
                gate_output_excerpt: None,
                verifier_task_id: None,
                verifier_engine: None,
                verifier_model: None,
                verifier_orthogonal: None,
                verdict: None,
                reason: None,
                blocking_points: Vec::new(),
                blocking_fingerprint: None,
                started_at: Some(now),
                finished_at: None,
            });
        } else if let Some(iter_rec) = cs.iterations.last_mut() {
            iter_rec.producer_task_id = Some(new_tid.to_string());
        }
    }
    let _ = st.delegation_store.bind_graph_step_task(
        new_tid,
        &graph.graph_id,
        step_id,
        suppress_step_notices,
    );
}

fn task_is_cancellable_for_graph(st: &DaemonState, task_id: &str) -> bool {
    st.delegation_store
        .get(task_id)
        .ok()
        .flatten()
        .is_some_and(|t| {
            matches!(
                t.state.as_str(),
                "queued"
                    | "starting"
                    | "mission_pending"
                    | "working"
                    | "waiting_approval"
                    | "waiting_user_input"
            )
        })
}

fn explain_escalation_effort(result: &mut Value, tier: u8, explicit_effort: bool) {
    if tier == 0
        || !explicit_effort
        || result["code"] != "routing_candidate_unavailable"
        || result["detail"]["blocking_axis"] != "effort"
        || result["detail"]["axis_reason"] != "effort_not_exposed"
    {
        return;
    }
    let advice = "Vérifiez convergence.escalation.effort de cette étape. Au palier 1, aucune option compatible ne déclare un effort séparé. Pour un futur graphe, choisissez une combinaison compatible dans fleet.options. Si l’effort est facultatif, retirez-le et omettez le bloc escalation s’il ne reste aucune surcharge ni plusieurs candidats. Préservez les contraintes imposées et les résultats précédents. Ne rejouez pas le graphe.";
    result["message"] = json!(advice);
    result["detail"]["message"] = json!(advice);
    result["detail"]["recovery"] = json!(advice);
    result["detail"]["field"] = json!("convergence.escalation.effort");
}

#[test]
fn escalation_effort_guidance_requires_explicit_override_and_catalogue_evidence() {
    let original = json!({"code":"routing_candidate_unavailable","detail":{
        "blocking_axis":"effort","axis_reason":"effort_not_exposed",
        "admission":{"state":"not_recorded"}}});
    for (tier, explicit) in [(0, true), (1, false)] {
        let mut other = original.clone();
        explain_escalation_effort(&mut other, tier, explicit);
        assert_eq!(other, original);
    }
    let mut other = original.clone();
    other["detail"]["axis_reason"] = json!("unsupported_value");
    let before = other.clone();
    explain_escalation_effort(&mut other, 1, true);
    assert_eq!(other, before);
    let mut result = original.clone();
    explain_escalation_effort(&mut result, 1, true);
    assert_eq!(
        result["detail"]["admission"],
        original["detail"]["admission"]
    );
    assert_eq!(result["detail"]["field"], "convergence.escalation.effort");
    assert!(
        result["message"]
            .as_str()
            .unwrap()
            .contains("omettez le bloc")
    );
}

// Une étape de map ne garde qu’un détail commun. Préciser le reçu dans
// chaque erreur avant la troncature pour distinguer les lots de cette étape.
fn capacity_receipt_hint(result: &Value, code: &str) -> &'static str {
    let detail = &result["detail"];
    if code != "routing_candidate_unavailable"
        || !detail["probe_targets"].as_array().is_some_and(|targets| {
            targets
                .iter()
                .any(|target| target["code"] == "resource_limit")
        })
    {
        return "";
    }
    match detail["admission"]["state"].as_str() {
        Some("pending") => "Admission en attente. Suivez cette demande sans rejouer le graphe. ",
        Some("not_recorded") => {
            "Aucun reçu à cette lecture. Vérifiez les appels en cours sans rejouer le graphe. "
        }
        _ => "",
    }
}

/// Construit un message d'erreur lisible pour un refus d'admission de graphe en
/// conservant les faits essentiels de `result["detail"]` (`stage`, `project_checks`,
/// `field`, `cause`) afin que le message ne renvoie jamais vers un détail absent.
fn format_admission_refusal_error(
    prefix: Option<&str>,
    result: &Value,
    code: &str,
    hint: &str,
    max_chars: usize,
) -> String {
    let msg = result["message"].as_str().unwrap_or(code);
    let mut facts = Vec::new();
    if let Some(detail) = result.get("detail").and_then(Value::as_object) {
        if let Some(stage) = detail.get("stage").and_then(Value::as_str)
            && !stage.is_empty()
        {
            facts.push(format!("stage={stage}"));
        }
        if let Some(checks) = detail.get("project_checks").and_then(Value::as_array) {
            let items: Vec<String> = checks
                .iter()
                .filter_map(|c| {
                    let machine = c.get("machine_id").and_then(Value::as_str)?;
                    let reason = c.get("code").and_then(Value::as_str)?;
                    Some(format!("{machine}:{reason}"))
                })
                .collect();
            if !items.is_empty() {
                facts.push(format!("project_checks={}", items.join(",")));
            }
        }
        if let Some(targets) = detail.get("probe_targets").and_then(Value::as_array) {
            let items: Vec<String> = targets
                .iter()
                .take(8)
                .filter_map(|t| {
                    let machine = t.get("machine_id").and_then(Value::as_str)?;
                    let reason = t.get("code").and_then(Value::as_str)?;
                    match t.get("candidates").and_then(Value::as_u64) {
                        Some(n) => Some(format!("{machine}:{reason}({n})")),
                        None => Some(format!("{machine}:{reason}")),
                    }
                })
                .collect();
            if !items.is_empty() {
                facts.push(format!("probe_targets={}", items.join(",")));
            }
        } else if let Some(reasons) = detail.get("reasons").and_then(Value::as_array) {
            let items: Vec<String> = reasons
                .iter()
                .take(8)
                .filter_map(|r| {
                    let reason = r.get("code").and_then(Value::as_str)?;
                    match r.get("candidates").and_then(Value::as_u64) {
                        Some(n) => Some(format!("{reason}({n})")),
                        None => Some(reason.to_owned()),
                    }
                })
                .collect();
            if !items.is_empty() {
                facts.push(format!("reasons={}", items.join(",")));
            }
        }
        if let Some(field) = detail.get("field").and_then(Value::as_str)
            && !field.is_empty()
        {
            facts.push(format!("field={field}"));
        }
        if let Some(cause) = detail.get("cause").and_then(Value::as_str)
            && !cause.is_empty()
        {
            facts.push(format!("cause={cause}"));
        }
    }
    let detail_suffix = if facts.is_empty() {
        String::new()
    } else {
        format!(" [{}]", facts.join("; "))
    };
    let head = match prefix {
        Some(p) if !p.is_empty() => format!("{p}:{code}"),
        _ => code.to_owned(),
    };
    let receipt = capacity_receipt_hint(result, code);
    format!("{head}: {receipt}{msg}{detail_suffix}{hint}")
        .chars()
        .take(max_chars)
        .collect()
}

/// Conserve une projection bornée de `result["detail"]` pour `bridget_graph_status`
/// (`stage`, `project_checks`, `probe_checks`, `probe_targets`, `reasons`, `admission`,
/// `field`, `cause`, `recovery`, `human_action`, etc.), sans jamais perdre les champs
/// de diagnostic cités dans le message d'erreur.
fn extract_admission_error_detail(result: &Value) -> Option<Value> {
    let detail = result.get("detail")?;
    let obj = detail.as_object()?;
    if obj.is_empty() {
        return None;
    }
    let serialized = serde_json::to_string(detail).ok()?;
    if serialized.len() <= 12_288 {
        return Some(detail.clone());
    }
    let mut compact = serde_json::Map::new();
    for key in [
        "stage",
        "probe_stage",
        "scope",
        "context_status",
        "admission",
        "project_checks",
        "probe_targets",
        "probe_checks",
        "reasons",
        "constraints",
        "verification",
        "worker_reason",
        "machine_id",
        "field",
        "cause",
        "recovery",
        "human_action",
        "resets_at",
    ] {
        if let Some(val) = obj.get(key) {
            let bounded = match (key, val) {
                ("probe_checks", Value::Array(items)) if items.len() > 8 => {
                    Value::Array(items.iter().take(8).cloned().collect())
                }
                ("probe_targets" | "reasons" | "project_checks", Value::Array(items))
                    if items.len() > 16 =>
                {
                    Value::Array(items.iter().take(16).cloned().collect())
                }
                _ => val.clone(),
            };
            compact.insert(key.to_owned(), bounded);
        }
    }
    (!compact.is_empty()).then_some(Value::Object(compact))
}

fn apply_admission_response_locked(
    graph: &mut NativeGraphRecord,
    idx: usize,
    step_id: &str,
    response: DaemonToWrapper,
    suppress_step_notices: bool,
    st: &DaemonState,
    now: i64,
) {
    match response {
        DaemonToWrapper::NativeDelegationResult { result } => {
            if result["status"] != "refused"
                && let Some(task_id) = result["task_id"].as_str()
            {
                adopt_step_start_task_locked(
                    graph,
                    idx,
                    step_id,
                    task_id,
                    suppress_step_notices,
                    st,
                    now,
                );
            } else {
                let code = result["code"]
                    .as_str()
                    .or_else(|| result["error"].as_str())
                    .unwrap_or("admission_refused");
                let req_id = graph.steps[idx].delegation.request_id.clone();
                if code == "envelope_mismatch"
                    && let Ok(Some(existing_tid)) = st
                        .delegation_store
                        .find_task_id_by_owner_and_request_id(&graph.owner, &req_id)
                {
                    adopt_step_start_task_locked(
                        graph,
                        idx,
                        step_id,
                        &existing_tid,
                        suppress_step_notices,
                        st,
                        now,
                    );
                    return;
                }
                let step = &graph.steps[idx];
                let worker = is_transient_worker_refusal(&result);
                if let Some(attempt) = start_wait_attempt(
                    code,
                    worker,
                    step.start_capacity_waits,
                    step.start_worker_waits,
                ) {
                    // Aucun lancement effectif : rendre la ronde et changer la clé une seule fois.
                    let frontier = step_is_frontier_launch(
                        graph.steps[idx].model_tier,
                        0,
                        &graph.steps[idx].delegation,
                    );
                    graph.budget_usage.total_rounds_used =
                        graph.budget_usage.total_rounds_used.saturating_sub(1);
                    if frontier {
                        graph.budget_usage.frontier_rounds_used =
                            graph.budget_usage.frontier_rounds_used.saturating_sub(1);
                    }
                    if worker {
                        let machines = worker_refusal_machines(&result);
                        notify_worker_wait(
                            st,
                            &graph.owner,
                            &graph.graph_id,
                            step_id,
                            &machines,
                            now,
                        );
                    } else if attempt == 0 {
                        notify_capacity_wait(
                            st,
                            &graph.owner,
                            &graph.graph_id,
                            step_id,
                            "étape",
                            now,
                        );
                    }
                    let step = &mut graph.steps[idx];
                    let waits = step.start_capacity_waits;
                    step.delegation.request_id =
                        capacity_wait_request_id(&step.delegation.request_id, waits, waits + 1);
                    step.start_capacity_waits += 1;
                    step.start_worker_waits += u16::from(worker);
                    step.start_not_before =
                        Some(now.saturating_add(verifier_capacity_wait_secs(attempt)));
                    step.state = "waiting_dependencies".into();
                    return;
                }
                graph.steps[idx].state = "failed".into();
                graph.steps[idx].error =
                    Some(format_admission_refusal_error(None, &result, code, "", 768));
                let mut detail =
                    extract_admission_error_detail(&result).unwrap_or_else(|| json!({}));
                // Le graphe ne rejoue pas cette clé et l'entretien clôt son admission :
                // le dire au parent, qui sinon ignore s'il peut relancer sans doublon.
                detail["graph_step_closed"] = json!(
                    "Étape close par le graphe avant toute tâche : aucune mission ne sera lancée sous cette clé. Pour reprendre ce travail, soumettre une nouvelle étape sous une nouvelle clé ; cela ne crée pas de doublon."
                );
                graph.steps[idx].error_detail = Some(detail);
                graph.steps[idx].finished_at = Some(now);
                if let Some(cs) = graph.steps[idx].convergence_state.as_mut() {
                    cs.phase = "done".into();
                    cs.outcome = Some("failed".into());
                }
            }
        }
        other => {
            graph.steps[idx].state = "failed".into();
            graph.steps[idx].error = Some(
                format!("unexpected_admission_response:{other:?}")
                    .chars()
                    .take(256)
                    .collect(),
            );
            graph.steps[idx].finished_at = Some(now);
            if let Some(cs) = graph.steps[idx].convergence_state.as_mut() {
                cs.phase = "done".into();
                cs.outcome = Some("failed".into());
            }
        }
    }
}

/// Lecture de l'état d'un graphe appartenant au parent (`bridget_graph_status`).
pub(super) fn handle_status(
    conn: &str,
    graph_id: &str,
    thread: Option<&str>,
    state: &Arc<Mutex<DaemonState>>,
) -> Value {
    let st = state.lock().recover_poison();
    if let Err(code) = super::native_delegation::recheck_attested_thread_pub(&st, conn, thread) {
        return graph_failure_with_action(
            &code,
            "Attestation du fil parent indisponible.",
            GRAPH_OWNER_ACCESS_NEXT_ACTION,
        );
    }
    let Some((owner, _)) = live_connection_identity(&st, conn) else {
        return graph_failure_with_action(
            "identity_unavailable",
            "Identité parent indisponible.",
            GRAPH_OWNER_ACCESS_NEXT_ACTION,
        );
    };
    let mut graph = match st.delegation_store.get_graph(graph_id) {
        Ok(Some(graph)) if graph.owner == owner => graph,
        _ => {
            return graph_failure(
                "graph_not_found",
                "Graphe introuvable dans votre périmètre de consultation. Le statut par MCP est réservé au fil propriétaire.",
            );
        }
    };
    let now = unix_timestamp();
    let _ = sync_steps_from_tasks(&st, &mut graph, now);
    let _ = propagate_graph_state(&mut graph, now);
    graph_view(&graph)
}

fn require_local_control_principal(st: &DaemonState, conn: &str) -> Result<(), Value> {
    if st.connection_roles.get(conn) != Some(&ConnectionRole::Client)
        || control_client_actor(st, conn).is_none()
        || st.conn_names.contains_key(conn)
        || !st.client_negotiations.get(conn).is_some_and(|client| {
            client
                .capabilities
                .contains(&ClientCapability::ControlStateV1)
        })
    {
        return Err(graph_failure(
            "human_principal_required",
            "Cette opération d'administration est réservée au contrôle local du principal humain.",
        ));
    }
    Ok(())
}

/// Lecture consolidée des métriques durables de convergence (tous paliers Time-Machine :
/// brut + journalier + mensuel) pour `bridget graphs metrics`.
pub(super) fn handle_metrics(
    conn: &str,
    project: Option<&str>,
    window_days: Option<u32>,
    compare: Option<(&str, &str)>,
    state: &Arc<Mutex<DaemonState>>,
) -> Value {
    let st = state.lock().recover_poison();
    if let Err(refusal) = require_local_control_principal(&st, conn) {
        return refusal;
    }
    let now = unix_timestamp();
    match st
        .delegation_store
        .query_convergence_metrics(project, window_days, compare, now)
    {
        Ok(report) => json!({
            "version": 1,
            "status": "ok",
            "report": report,
            "graph_monitor": {
                "last_cycle_at": st.delegation_store.graph_cycle_at.get(),
                "unreadable_rows": st.delegation_store.unreadable_graphs.get(),
            },
        }),
        Err(error) => graph_failure("metrics_query_failed", &error),
    }
}

/// Lecture, mise à jour et/ou exécution immédiate de la politique Time-Machine d'agrégation
/// et de purge (`bridget graphs metrics-policy`).
pub(super) fn handle_metrics_policy(
    conn: &str,
    update: Option<ConvergenceMetricsPolicyUpdate>,
    run_now: bool,
    state: &Arc<Mutex<DaemonState>>,
) -> Value {
    let mut st = state.lock().recover_poison();
    if let Err(refusal) = require_local_control_principal(&st, conn) {
        return refusal;
    }
    let now = unix_timestamp();
    let policy = if let Some(patch) = update {
        match st
            .delegation_store
            .update_convergence_metrics_policy(&patch, now)
        {
            Ok(p) => p,
            Err(error) => return graph_failure("metrics_policy_invalid", &error),
        }
    } else {
        match st.delegation_store.load_convergence_metrics_policy() {
            Ok(p) => p,
            Err(error) => return graph_failure("metrics_policy_unavailable", &error),
        }
    };
    let rollup = if run_now {
        match st
            .delegation_store
            .rollup_and_purge_convergence_metrics(now)
        {
            Ok(r) => Some(r),
            Err(error) => return graph_failure("metrics_rollup_failed", &error),
        }
    } else {
        None
    };
    json!({
        "version": 1,
        "status": "ok",
        "policy": policy,
        "rollup": rollup,
    })
}

/// Collecte les métriques de toutes les étapes de convergence nouvellement terminales
fn collect_step_usage_agents(
    st: &DaemonState,
    step: &NativeGraphStepRecord,
) -> Vec<(String, Option<String>)> {
    resolve_usage_agents(st, &step_usage_ids(step))
}

fn step_usage_ids(step: &NativeGraphStepRecord) -> BTreeSet<&str> {
    let mut task_ids: Vec<&str> = Vec::new();
    if let Some(tid) = step.task_id.as_deref() {
        task_ids.push(tid);
    }
    if let Some(cs) = step.convergence_state.as_ref() {
        if let Some(tid) = cs.producer_task_id.as_deref() {
            task_ids.push(tid);
        }
        if let Some(tid) = cs.verifier_task_id.as_deref() {
            task_ids.push(tid);
        }
        for tid in &cs.prior_producer_task_ids {
            task_ids.push(tid.as_str());
        }
        for it in &cs.iterations {
            if let Some(tid) = it.producer_task_id.as_deref() {
                task_ids.push(tid);
            }
            if let Some(tid) = it.verifier_task_id.as_deref() {
                task_ids.push(tid);
            }
        }
        for cand in &cs.escalation_candidates {
            if let Some(tid) = cand.producer_task_id.as_deref() {
                task_ids.push(tid);
            }
            if let Some(tid) = cand.verifier_task_id.as_deref() {
                task_ids.push(tid);
            }
        }
    }
    if let Some(ms) = step.map_state.as_ref() {
        for item in &ms.items {
            if let Some(tid) = item.task_id.as_deref() {
                task_ids.push(tid);
            }
        }
    }
    task_ids.into_iter().collect()
}

fn resolve_usage_agents(st: &DaemonState, ids: &BTreeSet<&str>) -> Vec<(String, Option<String>)> {
    let mut agents = Vec::new();
    for &tid in ids {
        if let Ok(Some(task)) = st.delegation_store.get(tid)
            && !task.child.is_empty()
        {
            agents.push((task.child, task.child_instance));
        }
    }
    agents
}

/// Collecte les étapes terminales (convergées ou simples) dont la métrique n'a pas encore été
/// enregistrée, joint leurs tokens attestés depuis `execution_usage_totals` et le
/// `bridget_build_id` du graphe, puis persiste atomiquement graphe + métriques.
fn persist_graph_with_pending_metrics(st: &DaemonState, graph: &mut NativeGraphRecord, now: i64) {
    let project = graph
        .communication_project
        .as_ref()
        .map(|p| p.root.clone())
        .unwrap_or_default();
    let build_id = if graph.bridget_build_id.is_empty() {
        crate::build_info::BUILD_ID.to_string()
    } else {
        graph.bridget_build_id.clone()
    };
    let mut rows = Vec::new();
    for step in &mut graph.steps {
        if !step_is_terminal(&step.state) {
            continue;
        }
        if matches!(
            step.state.as_str(),
            "skipped_dependency_failed" | "skipped_condition_not_met"
        ) {
            continue;
        }
        let already_recorded = step.metrics_recorded
            || step
                .convergence_state
                .as_ref()
                .is_some_and(|cs| cs.metrics_recorded);
        if already_recorded {
            continue;
        }
        let ids = step_usage_ids(step);
        let usage_expected = ids.len() as u32;
        let usage_agents = resolve_usage_agents(st, &ids);
        let usage_since = step.started_at.unwrap_or(graph.created_at);
        let (usage, measured) = match st.store.task_usage_coverage(&usage_agents, usage_since) {
            Ok(tokens) => tokens,
            Err(error) => {
                warn!(
                    "graphe {} étape {}: lecture tokens échouée ({error})",
                    graph.graph_id, step.step_id
                );
                Default::default()
            }
        };
        let producer_engine = step
            .delegation
            .engine
            .as_deref()
            .map(super::native_delegation::normalize_engine_family)
            .filter(|s| !s.is_empty())
            .unwrap_or("auto")
            .to_string();
        let producer_model = step
            .convergence_state
            .as_ref()
            .and_then(|cs| {
                cs.iterations
                    .iter()
                    .rev()
                    .find_map(|it| it.producer_model.clone())
            })
            .or_else(|| step.delegation.model.clone())
            .unwrap_or_default();
        let model_tier = step
            .model_tier
            .map(|t| t.as_str().to_string())
            .unwrap_or_default();
        let started = step.started_at.unwrap_or(graph.created_at);
        let finished = step.finished_at.unwrap_or(now);
        let duration_secs = finished.saturating_sub(started).max(0);

        if let Some(cs) = step.convergence_state.as_mut() {
            let outcome = cs.outcome.clone().unwrap_or_else(|| step.state.clone());
            let verifier_engine = cs
                .iterations
                .iter()
                .rev()
                .find_map(|it| it.verifier_engine.as_deref())
                .or_else(|| {
                    step.convergence
                        .as_ref()
                        .and_then(|c| c.verify.engine.as_deref())
                })
                .map(super::native_delegation::normalize_engine_family)
                .filter(|s| !s.is_empty())
                .unwrap_or("auto")
                .to_string();
            let verifier_model = cs
                .iterations
                .iter()
                .rev()
                .find_map(|it| it.verifier_model.clone())
                .or_else(|| {
                    step.convergence
                        .as_ref()
                        .and_then(|c| c.verify.model.clone())
                })
                .unwrap_or_default();
            let verifier_orthogonal = cs
                .iterations
                .iter()
                .any(|it| it.verifier_orthogonal == Some(true))
                || (producer_engine != "auto"
                    && verifier_engine != "auto"
                    && !producer_engine.is_empty()
                    && !verifier_engine.is_empty()
                    && producer_engine != verifier_engine);
            let tier1_iterations = cs.iterations.iter().filter(|it| it.tier == 0).count() as u32;
            let tier2_iterations = cs.iterations.iter().filter(|it| it.tier > 0).count() as u32;
            let iterations_used = (cs.iterations.len() as u32)
                .max(u32::from(cs.current_iteration))
                .min(u32::from(MAX_TOTAL_CONVERGENCE_ITERATIONS));
            let effective_roadmap = step
                .delegation
                .roadmap_ref
                .as_ref()
                .or(graph.roadmap_ref.as_ref());
            let roadmap_project = effective_roadmap
                .map(|r| r.project_id.clone())
                .unwrap_or_default();
            let roadmap_item = effective_roadmap
                .map(|r| r.item_id.clone())
                .unwrap_or_default();
            let gate_configured = step.convergence.as_ref().is_some_and(|c| c.gate.is_some());
            rows.push(ConvergenceMetricRawRow {
                graph_id: graph.graph_id.clone(),
                step_id: step.step_id.clone(),
                project: project.clone(),
                bridget_build_id: build_id.clone(),
                model_tier,
                producer_engine,
                producer_model,
                verifier_engine,
                verifier_model,
                first_verifier_engine: cs
                    .iterations
                    .first()
                    .and_then(|it| it.verifier_engine.clone()),
                first_verifier_model: cs
                    .iterations
                    .first()
                    .and_then(|it| it.verifier_model.clone()),
                first_approved: cs
                    .iterations
                    .first()
                    .and_then(|it| match it.verdict.as_deref() {
                        Some("approve") => Some(true),
                        Some("revise" | "escalate") => Some(false),
                        _ => None,
                    }),
                verifier_orthogonal,
                outcome,
                iterations_used,
                tier1_iterations,
                tier2_iterations,
                tier_escalated: cs.tier_escalated,
                gate_configured,
                gate_runs: cs.gate_runs,
                gate_failures: cs.gate_failures,
                gate_saved_verifier_calls: cs.gate_saved_verifier_calls,
                stagnation_saved_iterations: cs.stagnation_saved_iterations,
                duration_secs,
                usage_expected,
                usage_measured: measured as u32,
                input_tokens: usage.input_tokens,
                output_tokens: usage.output_tokens,
                cache_creation_input_tokens: usage.cache_creation_input_tokens,
                cache_read_input_tokens: usage.cache_read_input_tokens,
                blackboard_reads: step.blackboard_reads_injected,
                blackboard_writes: step.blackboard_writes_applied,
                roadmap_project,
                roadmap_item,
                finished_at: finished,
            });
            cs.metrics_recorded = true;
            step.metrics_recorded = true;
        } else {
            let effective_roadmap = step
                .delegation
                .roadmap_ref
                .as_ref()
                .or(graph.roadmap_ref.as_ref());
            let roadmap_project = effective_roadmap
                .map(|r| r.project_id.clone())
                .unwrap_or_default();
            let roadmap_item = effective_roadmap
                .map(|r| r.item_id.clone())
                .unwrap_or_default();
            let outcome = if step
                .error
                .as_deref()
                .is_some_and(|e| e.starts_with("budget_exhausted"))
            {
                "budget_exhausted".to_string()
            } else {
                step.state.clone()
            };
            rows.push(ConvergenceMetricRawRow {
                graph_id: graph.graph_id.clone(),
                step_id: step.step_id.clone(),
                project: project.clone(),
                bridget_build_id: build_id.clone(),
                model_tier,
                producer_engine,
                producer_model,
                first_verifier_engine: None,
                first_verifier_model: None,
                first_approved: None,
                verifier_engine: String::new(),
                verifier_model: String::new(),
                verifier_orthogonal: false,
                outcome,
                iterations_used: 1,
                tier1_iterations: 1,
                tier2_iterations: 0,
                tier_escalated: false,
                gate_configured: false,
                gate_runs: 0,
                gate_failures: 0,
                gate_saved_verifier_calls: 0,
                stagnation_saved_iterations: 0,
                duration_secs,
                usage_expected,
                usage_measured: measured as u32,
                input_tokens: usage.input_tokens,
                output_tokens: usage.output_tokens,
                cache_creation_input_tokens: usage.cache_creation_input_tokens,
                cache_read_input_tokens: usage.cache_read_input_tokens,
                blackboard_reads: step.blackboard_reads_injected,
                blackboard_writes: step.blackboard_writes_applied,
                roadmap_project,
                roadmap_item,
                finished_at: finished,
            });
            step.metrics_recorded = true;
        }
    }
    if rows.is_empty() {
        let _ = st.delegation_store.save_graph(graph);
    } else if let Err(error) = st.delegation_store.save_graph_with_metrics(graph, &rows) {
        warn!(
            "graphe {}: échec sauvegarde atomique graphe+métriques : {error}",
            graph.graph_id
        );
    }
}

/// Phase 1 (sous verrou `DaemonState`) partagée entre `bridget_graph_cancel` (agent)
/// et `ActivityGraphCancel` (principal humain local, Spec 319).
/// Retourne la liste des `task_id` en cours à annuler hors verrou.
fn cancel_graph_phase1(
    st: &DaemonState,
    graph: &mut NativeGraphRecord,
    reject_terminal: bool,
) -> Result<Vec<String>, Value> {
    if reject_terminal && graph.state != "running" {
        return Err(graph_failure(
            "graph_not_active",
            "Ce graphe est déjà terminé et ne peut plus être annulé.",
        ));
    }
    let cancel_reason = if reject_terminal {
        "graph_cancelled_by_human_console"
    } else {
        "graph_cancelled"
    };
    let now = unix_timestamp();
    let mut tasks_to_cancel = Vec::new();
    for step in &mut graph.steps {
        match step.state.as_str() {
            "waiting_dependencies" => {
                step.state = "cancelled".into();
                step.error.get_or_insert_with(|| cancel_reason.into());
                step.finished_at = Some(now);
            }
            "launching" => {
                let orphan_tid = step.task_id.clone().or_else(|| {
                    st.delegation_store
                        .find_task_id_by_owner_and_request_id(
                            &graph.owner,
                            &step.delegation.request_id,
                        )
                        .ok()
                        .flatten()
                });
                if let Some(tid) = orphan_tid
                    && !tasks_to_cancel.contains(&tid)
                    && task_is_cancellable_for_graph(st, &tid)
                {
                    tasks_to_cancel.push(tid);
                }
                step.state = "cancelled".into();
                step.error.get_or_insert_with(|| cancel_reason.into());
                step.finished_at = Some(now);
            }
            "running" => {
                if let Some(tid) = step.task_id.clone()
                    && !tasks_to_cancel.contains(&tid)
                    && task_is_cancellable_for_graph(st, &tid)
                {
                    tasks_to_cancel.push(tid);
                }
                if let Some(cs) = step.convergence_state.as_mut() {
                    let mut candidates: Vec<String> = Vec::new();
                    if let Some(ptid) = cs.producer_task_id.as_ref() {
                        candidates.push(ptid.clone());
                    }
                    if let Some(vtid) = cs.verifier_task_id.as_ref() {
                        candidates.push(vtid.clone());
                    }
                    for prior in &cs.prior_producer_task_ids {
                        candidates.push(prior.clone());
                    }
                    for cand in &mut cs.escalation_candidates {
                        if let Some(ptid) = cand.producer_task_id.as_ref() {
                            candidates.push(ptid.clone());
                        }
                        if let Some(vtid) = cand.verifier_task_id.as_ref() {
                            candidates.push(vtid.clone());
                        }
                        if !candidate_is_terminal(&cand.phase) {
                            cand.phase = "cancelled".into();
                        }
                    }
                    for cid in candidates {
                        if !tasks_to_cancel.contains(&cid)
                            && task_is_cancellable_for_graph(st, &cid)
                        {
                            tasks_to_cancel.push(cid);
                        }
                    }
                    cs.phase = "done".into();
                    cs.outcome.get_or_insert_with(|| "cancelled".into());
                }
                if let Some(ms) = step.map_state.as_mut() {
                    for item in &mut ms.items {
                        let item_tid = item.task_id.clone().or_else(|| {
                            if item.state == "launching" {
                                let req = map_item_request_id(
                                    &graph.request_id,
                                    &step.step_id,
                                    item.index,
                                    "new",
                                );
                                st.delegation_store
                                    .find_task_id_by_owner_and_request_id(&graph.owner, &req)
                                    .ok()
                                    .flatten()
                            } else {
                                None
                            }
                        });
                        if let Some(tid) = item_tid
                            && !tasks_to_cancel.contains(&tid)
                            && task_is_cancellable_for_graph(st, &tid)
                        {
                            tasks_to_cancel.push(tid);
                        }
                        if matches!(item.state.as_str(), "pending" | "launching" | "running") {
                            item.state = "cancelled".into();
                            item.finished_at.get_or_insert(now);
                        }
                    }
                    for slot in &mut ms.worker_slots {
                        slot.busy = false;
                    }
                }
                step.state = "cancelled".into();
                step.error.get_or_insert_with(|| cancel_reason.into());
                step.finished_at = Some(now);
            }
            _ => {}
        }
    }
    graph.state = "cancelled".into();
    graph.updated_at = now;
    persist_graph_with_pending_metrics(st, graph, now);
    Ok(tasks_to_cancel)
}

/// Annulation d'un graphe appartenant au parent (`bridget_graph_cancel`).
pub(super) fn handle_cancel(
    conn: &str,
    graph_id: &str,
    thread: Option<&str>,
    state: &Arc<Mutex<DaemonState>>,
) -> Value {
    let (mut graph, running_tasks) = {
        let st = state.lock().recover_poison();
        if let Err(code) = super::native_delegation::recheck_attested_thread_pub(&st, conn, thread)
        {
            return graph_failure_with_action(
                &code,
                "Attestation du fil parent indisponible.",
                GRAPH_OWNER_ACCESS_NEXT_ACTION,
            );
        }
        let Some((owner, _)) = live_connection_identity(&st, conn) else {
            return graph_failure_with_action(
                "identity_unavailable",
                "Identité parent indisponible.",
                GRAPH_OWNER_ACCESS_NEXT_ACTION,
            );
        };
        let Ok(Some(mut graph)) = st.delegation_store.get_graph(graph_id) else {
            return graph_failure("graph_not_found", "Graphe introuvable.");
        };
        if graph.owner != owner {
            return graph_failure("graph_not_found", "Graphe introuvable.");
        }
        match cancel_graph_phase1(&st, &mut graph, false) {
            Ok(tasks) => (graph, tasks),
            Err(err) => return err,
        }
    };

    for tid in running_tasks {
        let _ = cancel_task_for_graph(&graph, &tid, state);
    }
    let done_at = unix_timestamp();
    graph.updated_at = done_at;
    {
        let st = state.lock().recover_poison();
        persist_graph_with_pending_metrics(&st, &mut graph, done_at);
    }
    if crate::kairn_bridge::is_kairn_configured() {
        for ev in build_graph_presence_events(&graph, done_at) {
            crate::kairn_bridge::emit_presence(ev);
        }
    }
    graph_view(&graph)
}

/// Annulation d'un graphe actif par le principal humain local depuis `bridget ui` (Spec 319).
pub(super) fn handle_activity_graph_cancel(
    conn: &str,
    graph_id: &str,
    state: &Arc<Mutex<DaemonState>>,
) -> Value {
    let (mut graph, running_tasks) = {
        let st = state.lock().recover_poison();
        if let Err(refusal) = require_local_control_principal(&st, conn) {
            return refusal;
        }
        let Ok(Some(mut graph)) = st.delegation_store.get_graph(graph_id) else {
            return graph_failure("graph_not_found", "Graphe introuvable.");
        };
        match cancel_graph_phase1(&st, &mut graph, true) {
            Ok(tasks) => (graph, tasks),
            Err(err) => return err,
        }
    };

    let mut cancelled_tasks = 0u32;
    let mut cancel_errors: Vec<String> = Vec::new();
    for tid in running_tasks {
        match cancel_task_for_graph(&graph, &tid, state) {
            Ok(()) => cancelled_tasks = cancelled_tasks.saturating_add(1),
            Err(err) => cancel_errors.push(format!("{tid}: {err}")),
        }
    }
    let done_at = unix_timestamp();
    graph.updated_at = done_at;
    {
        let st = state.lock().recover_poison();
        persist_graph_with_pending_metrics(&st, &mut graph, done_at);
    }
    if crate::kairn_bridge::is_kairn_configured() {
        for ev in build_graph_presence_events(&graph, done_at) {
            crate::kairn_bridge::emit_presence(ev);
        }
    }
    let mut view = graph_view(&graph);
    if let Some(obj) = view.as_object_mut() {
        obj.insert("cancelled_tasks".into(), json!(cancelled_tasks));
        obj.insert("cancel_errors".into(), json!(cancel_errors));
    }
    view
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        text.to_string()
    } else {
        let mut out: String = text.chars().take(max_chars).collect();
        out.push('…');
        out
    }
}

fn short_project_name(path: &str) -> Option<String> {
    let trimmed = path.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let p = std::path::Path::new(trimmed);
    let target = if p.file_name().and_then(|s| s.to_str()) == Some(".git") {
        p.parent().unwrap_or(p)
    } else {
        p
    };
    target
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty() && *s != ".git")
        .map(str::to_string)
        .or_else(|| Some(trimmed.to_string()))
}

fn first_line_title(text: &str, fallback: &str) -> String {
    let line = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or(fallback);
    truncate_chars(line, 110)
}

fn derive_graph_finished_at(graph: &NativeGraphRecord) -> Option<i64> {
    if graph.state == "running" {
        return None;
    }
    graph
        .steps
        .iter()
        .filter_map(|s| s.finished_at)
        .max()
        .or(Some(graph.updated_at))
}

fn task_effective_model(task: &crate::delegation::Task) -> Option<&str> {
    match &task.request {
        NativeDelegationRequest::Delegate { model, .. } if !model.trim().is_empty() => {
            Some(model.as_str())
        }
        NativeDelegationRequest::AutoDelegateV2(req) => req.model.as_deref(),
        _ => None,
    }
}

fn infer_engine_from_task(task: &crate::delegation::Task) -> String {
    let raw = match &task.request {
        NativeDelegationRequest::Delegate {
            agent_type, model, ..
        } => {
            if !agent_type.is_empty() {
                agent_type.as_str()
            } else {
                model.as_str()
            }
        }
        NativeDelegationRequest::AutoDelegateV2(req) => req
            .engine
            .as_deref()
            .or(req.model.as_deref())
            .unwrap_or(&task.definition.command),
        _ => task.definition.command.as_str(),
    };
    let norm = super::native_delegation::normalize_engine_family(raw);
    if norm.is_empty() {
        let cmd_norm = super::native_delegation::normalize_engine_family(&task.definition.command);
        if cmd_norm.is_empty() {
            "auto".to_string()
        } else {
            cmd_norm.to_string()
        }
    } else {
        norm.to_string()
    }
}

fn extract_task_model_prompt_machine(
    task: &crate::delegation::Task,
) -> (Option<String>, String, Option<String>) {
    let (model, prompt, req_machine) = match &task.request {
        NativeDelegationRequest::Delegate {
            model,
            task: prompt,
            machine_id,
            ..
        } => (
            if model.is_empty() {
                None
            } else {
                Some(model.clone())
            },
            prompt.clone(),
            machine_id.clone(),
        ),
        NativeDelegationRequest::AutoDelegateV2(req) => {
            (req.model.clone(), req.task.clone(), req.machine_id.clone())
        }
        _ => (None, String::new(), None),
    };
    let machine = task
        .remote_placement
        .as_ref()
        .map(|p| p.machine_id.clone())
        .or(req_machine);
    (model, prompt, machine)
}

fn task_phase_label(state: &str) -> &'static str {
    match state {
        "queued" | "admitted" => "Admise",
        "starting" | "mission_pending" => "Démarrage",
        "working" => "En cours",
        "waiting_for_children" => "Attente sous-tâches",
        "cancelling" => "Annulation…",
        "result_available" => "Terminée",
        "failed" => "Échec",
        "cancelled" => "Annulée",
        _ => "Inconnu",
    }
}

fn graph_summary_item(graph: &NativeGraphRecord) -> Value {
    let total = graph.steps.len();
    let completed = graph
        .steps
        .iter()
        .filter(|s| s.state == "completed")
        .count();
    let skipped = graph
        .steps
        .iter()
        .filter(|s| {
            matches!(
                s.state.as_str(),
                "skipped_condition_not_met" | "skipped_dependency_failed"
            )
        })
        .count();
    let running = graph
        .steps
        .iter()
        .filter(|s| matches!(s.state.as_str(), "running" | "launching"))
        .count();
    let waiting = graph
        .steps
        .iter()
        .filter(|s| s.state == "waiting_dependencies")
        .count();
    let failed = graph.steps.iter().filter(|s| s.state == "failed").count();
    let cancelled = graph
        .steps
        .iter()
        .filter(|s| s.state == "cancelled")
        .count();
    let done = completed + skipped + failed + cancelled;

    let mut engines_set = BTreeSet::new();
    let mut models_set = BTreeSet::new();
    let mut machine_id: Option<String> = None;
    let mut has_convergence = false;
    let mut has_map = false;
    let mut has_fallback_branch = false;
    let mut tier_escalated = false;
    for s in &graph.steps {
        if let Some(eng) = s.delegation.engine.as_deref() {
            let norm = super::native_delegation::normalize_engine_family(eng);
            if !norm.is_empty() {
                engines_set.insert(norm.to_string());
            }
        }
        if let Some(m) = s.delegation.model.as_deref().filter(|m| !m.is_empty()) {
            models_set.insert(m.to_string());
        }
        if machine_id.is_none() {
            machine_id = s.delegation.machine_id.clone();
        }
        if let Some(cs) = s.convergence_state.as_ref() {
            has_convergence = true;
            if cs.tier_escalated {
                tier_escalated = true;
            }
            for it in &cs.iterations {
                for eng in [it.producer_engine.as_deref(), it.verifier_engine.as_deref()]
                    .into_iter()
                    .flatten()
                {
                    let norm = super::native_delegation::normalize_engine_family(eng);
                    if !norm.is_empty() {
                        engines_set.insert(norm.to_string());
                    }
                }
            }
        }
        if s.map_state.is_some() || s.map.is_some() {
            has_map = true;
        }
        if s.when != GraphStepCondition::AllSucceeded {
            has_fallback_branch = true;
        }
    }
    let fallback_recovered = graph
        .steps
        .iter()
        .any(|s| s.when != GraphStepCondition::AllSucceeded && s.state == "completed")
        && graph.steps.iter().any(|s| s.state == "failed");

    let project = graph
        .communication_project
        .as_ref()
        .and_then(|p| short_project_name(&p.root))
        .or_else(|| {
            graph
                .steps
                .first()
                .and_then(|s| short_project_name(&s.delegation.cwd))
        });
    let title = graph
        .title
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(|t| truncate_chars(t, 110))
        .unwrap_or_else(|| {
            graph
                .steps
                .first()
                .map(|s| first_line_title(&s.delegation.task, &graph.graph_id))
                .unwrap_or_else(|| graph.graph_id.clone())
        });
    let engines: Vec<String> = engines_set.into_iter().collect();
    let model = if models_set.len() == 1 {
        models_set.into_iter().next()
    } else if models_set.len() > 1 {
        Some(format!("{} modèles", models_set.len()))
    } else {
        None
    };

    json!({
        "kind": "graph",
        "id": graph.graph_id,
        "title": title,
        "state": graph.state,
        "is_active": graph.state == "running",
        "holds_slot": graph.state == "running",
        "owner": graph.owner,
        "project": project,
        "engines": engines,
        "model": model,
        "machine_id": machine_id,
        "created_at": graph.created_at,
        "updated_at": graph.updated_at,
        "finished_at": derive_graph_finished_at(graph),
        "progress": {
            "mode": "ratio",
            "done": done,
            "total": total,
            "completed": completed,
            "skipped": skipped,
            "running": running,
            "waiting": waiting,
            "failed": failed,
            "cancelled": cancelled,
            "step_states": graph.steps.iter().map(|s| s.state.as_str()).collect::<Vec<_>>(),
            "label": format!("{done}/{total} étape{}", if total > 1 { "s" } else { "" }),
            "budget_rounds_used": graph.budget_usage.total_rounds_used,
            "budget_max_rounds": graph.budget.as_ref().and_then(|b| b.max_total_rounds),
        },
        "features": {
            "has_convergence": has_convergence,
            "has_map": has_map,
            "has_fallback_branch": has_fallback_branch,
            "fallback_recovered": fallback_recovered,
            "tier_escalated": tier_escalated,
            "has_budget": graph.budget.is_some(),
        },
        "roadmap_ref": graph.roadmap_ref,
    })
}

fn task_summary_item(task: &crate::delegation::Task) -> Value {
    let engine = infer_engine_from_task(task);
    let (model, prompt, machine_id) = extract_task_model_prompt_machine(task);
    let project = short_project_name(&task.cwd);
    let title = first_line_title(&prompt, &task.task_id);
    let is_active = !task.terminal();
    let updated_at = task.updated_at.max(task.created_at);
    json!({
        "kind": "task",
        "id": task.task_id,
        "title": title,
        "state": task.state,
        "is_active": is_active,
        "holds_slot": task.holds_slot(),
        "owner": task.owner,
        "project": project,
        "engines": [engine],
        "model": model,
        "machine_id": machine_id,
        "created_at": task.created_at,
        "updated_at": updated_at,
        "finished_at": task.completed_at,
        "progress": {
            "mode": "phase",
            "phase": task.state,
            "phase_label": task_phase_label(&task.state),
            "rounds": task.round_no(),
            "label": task_phase_label(&task.state),
        },
        "features": {
            "has_convergence": false,
            "has_map": false,
            "has_fallback_branch": false,
            "fallback_recovered": false,
            "tier_escalated": false,
            "has_budget": false,
        },
        "roadmap_ref": task.roadmap_ref,
    })
}

fn item_matches_state(item: &Value, state_filter: &str) -> bool {
    let is_active = item["is_active"].as_bool().unwrap_or(false);
    let state = item["state"].as_str().unwrap_or("");
    match state_filter {
        "all" | "" => true,
        "active" => is_active,
        "completed" => matches!(state, "completed" | "result_available"),
        "failed" => matches!(state, "failed" | "partial_failure"),
        "cancelled" => state == "cancelled",
        other => state == other,
    }
}

/// Lecture unifiée (humain local uniquement) des graphes et tâches unitaires (`bridget ui`, Spec 319).
#[allow(clippy::too_many_arguments)]
pub(super) fn handle_activity_list(
    conn: &str,
    state_filter: Option<&str>,
    kind_filter: Option<&str>,
    engine_filter: Option<&str>,
    project_filter: Option<&str>,
    query_filter: Option<&str>,
    multi_only: bool,
    limit: Option<u32>,
    watermark_only: bool,
    state: &Arc<Mutex<DaemonState>>,
) -> Value {
    let st = state.lock().recover_poison();
    if let Err(refusal) = require_local_control_principal(&st, conn) {
        return refusal;
    }
    let (boot_nonce, generation, active_graphs, active_tasks) =
        st.delegation_store.activity_watermark();
    let watermark = json!({
        "boot_nonce": boot_nonce,
        "generation": generation,
        "active_graphs": active_graphs,
        "active_tasks": active_tasks,
        "token": format!("{boot_nonce}:{generation}"),
    });
    if watermark_only {
        return json!({
            "version": 1,
            "status": "ok",
            "watermark": watermark,
        });
    }

    let now = unix_timestamp();
    let kind_norm = kind_filter.unwrap_or("all").trim().to_ascii_lowercase();
    let state_norm = state_filter.unwrap_or("all").trim().to_ascii_lowercase();
    let engine_norm = engine_filter
        .map(|e| e.trim().to_ascii_lowercase())
        .filter(|e| !e.is_empty() && e != "all");
    let project_norm = project_filter
        .map(|p| p.trim().to_ascii_lowercase())
        .filter(|p| !p.is_empty() && p != "all");
    let query_tokens: Vec<String> = query_filter
        .unwrap_or("")
        .split_whitespace()
        .map(|t| t.trim().to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect();
    let capped_limit = limit.unwrap_or(40).clamp(1, 100) as usize;
    // En recherche libre ou multi-nœuds, balayer toute la fenêtre historique bornée (<= 512)
    // afin de retrouver les graphes anciens par ID, titre, projet ou étape.
    let sql_limit = if !query_tokens.is_empty() || multi_only {
        512
    } else if engine_norm.is_some() || project_norm.is_some() {
        (capped_limit * 4).clamp(100, 256)
    } else {
        capped_limit
    };

    enum PageSource {
        Graph(NativeGraphRecord),
        Task(crate::delegation::Task),
    }

    let mut items: Vec<(bool, i64, String, Value, PageSource)> = Vec::new();
    if (kind_norm == "all" || kind_norm == "graph" || multi_only)
        && let Ok(graphs) = st
            .delegation_store
            .list_activity_graphs(&state_norm, sql_limit)
    {
        for g in graphs {
            if multi_only && g.steps.len() <= 1 {
                continue;
            }
            let row = graph_summary_item(&g);
            items.push((
                row["is_active"].as_bool().unwrap_or(false),
                row["updated_at"].as_i64().unwrap_or(0),
                g.graph_id.clone(),
                row,
                PageSource::Graph(g),
            ));
        }
    }
    if !multi_only
        && (kind_norm == "all" || kind_norm == "task")
        && let Ok(tasks) = st
            .delegation_store
            .list_standalone_tasks(&state_norm, sql_limit)
    {
        for t in tasks {
            let row = task_summary_item(&t);
            items.push((
                row["is_active"].as_bool().unwrap_or(false),
                row["updated_at"].as_i64().unwrap_or(0),
                t.task_id.clone(),
                row,
                PageSource::Task(t),
            ));
        }
    }

    items.retain(|(_, _, _, item, src)| {
        if !item_matches_state(item, &state_norm) {
            return false;
        }
        if let Some(eng) = engine_norm.as_deref() {
            let has_eng = item["engines"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some(eng)));
            if !has_eng {
                return false;
            }
        }
        if let Some(proj) = project_norm.as_deref() {
            let p_match = item["project"]
                .as_str()
                .is_some_and(|p| p.to_ascii_lowercase().contains(proj));
            if !p_match {
                return false;
            }
        }
        if !query_tokens.is_empty() {
            let mut hay = String::with_capacity(256);
            for field in ["id", "title", "project", "model", "machine_id", "state"] {
                if let Some(v) = item[field].as_str() {
                    hay.push_str(v);
                    hay.push(' ');
                }
            }
            if let Some(engs) = item["engines"].as_array() {
                for e in engs {
                    if let Some(s) = e.as_str() {
                        hay.push_str(s);
                        hay.push(' ');
                    }
                }
            }
            match src {
                PageSource::Graph(g) => {
                    for s in &g.steps {
                        hay.push_str(&s.step_id);
                        hay.push(' ');
                        if let Some(err) = s.error.as_deref() {
                            hay.push_str(err);
                            hay.push(' ');
                        }
                    }
                }
                PageSource::Task(t) => {
                    if let Some(err) = t.error.as_deref() {
                        hay.push_str(err);
                        hay.push(' ');
                    }
                }
            }
            let hay_low = hay.to_ascii_lowercase();
            if !query_tokens.iter().all(|tok| hay_low.contains(tok)) {
                return false;
            }
        }
        true
    });

    items.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| b.2.cmp(&a.2))
    });
    let total_matched = items.len();
    let mut page_entries: Vec<(Value, PageSource)> = items
        .into_iter()
        .take(capped_limit)
        .map(|(_, _, _, v, src)| (v, src))
        .collect();

    // Enrichissement en 1 seule requête SQL groupée (0 N+1) des tokens, coûts et durées pour la page.
    let mut all_agents: Vec<(String, Option<String>)> = Vec::new();
    let mut item_agents: Vec<Vec<String>> = Vec::with_capacity(page_entries.len());
    let mut min_created_at = now;
    for (row, src) in &page_entries {
        if let Some(c) = row["created_at"].as_i64() {
            min_created_at = min_created_at.min(c);
        }
        let mut keys = Vec::new();
        match src {
            PageSource::Graph(g) => {
                let mut seen = BTreeSet::new();
                for step in &g.steps {
                    for (agent_id, inst_id) in collect_step_usage_agents(&st, step) {
                        if seen.insert(agent_id.clone()) {
                            keys.push(agent_id.clone());
                            all_agents.push((agent_id, inst_id));
                        }
                    }
                }
            }
            PageSource::Task(t) => {
                if !t.child.is_empty() {
                    keys.push(t.child.clone());
                    all_agents.push((t.child.clone(), t.child_instance.clone()));
                }
            }
        }
        item_agents.push(keys);
    }
    let usage_map = st
        .store
        .usage_map_for_agents(&all_agents, min_created_at)
        .unwrap_or_default();

    let mut page_total_tokens: u64 = 0;
    let mut page_total_cost_usd: f64 = 0.0;
    let mut page_total_duration_secs: i64 = 0;
    let mut page: Vec<Value> = Vec::with_capacity(page_entries.len());
    for ((mut row, src), agent_keys) in page_entries.drain(..).zip(item_agents.into_iter()) {
        let mut tok = bridget_transport::protocol::UsageTokens::default();
        for k in &agent_keys {
            if let Some(u) = usage_map.get(k) {
                tok.input_tokens = tok.input_tokens.saturating_add(u.input_tokens);
                tok.output_tokens = tok.output_tokens.saturating_add(u.output_tokens);
                tok.cache_creation_input_tokens = tok
                    .cache_creation_input_tokens
                    .saturating_add(u.cache_creation_input_tokens);
                tok.cache_read_input_tokens = tok
                    .cache_read_input_tokens
                    .saturating_add(u.cache_read_input_tokens);
            }
        }
        let total_tok = tok
            .input_tokens
            .saturating_add(tok.output_tokens)
            .saturating_add(tok.cache_creation_input_tokens)
            .saturating_add(tok.cache_read_input_tokens);
        let model_hint = match &src {
            PageSource::Graph(g) => g
                .steps
                .iter()
                .find_map(|s| s.delegation.model.as_deref())
                .unwrap_or(""),
            PageSource::Task(_) => row["model"].as_str().unwrap_or(""),
        };
        let cost = if total_tok > 0 {
            let c = crate::convergence_metrics::estimate_tokens_cost_usd(
                model_hint,
                tok.input_tokens,
                tok.output_tokens,
                tok.cache_creation_input_tokens,
                tok.cache_read_input_tokens,
            );
            page_total_cost_usd += c;
            Some(c)
        } else {
            None
        };
        let start_ts = match &src {
            PageSource::Task(t) => t.started_at.unwrap_or(t.created_at),
            PageSource::Graph(g) => g.created_at,
        };
        let end_ts = row["finished_at"].as_i64().unwrap_or(now);
        let duration_secs = end_ts.saturating_sub(start_ts).max(0);
        page_total_tokens = page_total_tokens.saturating_add(total_tok);
        page_total_duration_secs = page_total_duration_secs.saturating_add(duration_secs);
        if let Some(obj) = row.as_object_mut() {
            obj.insert("duration_secs".into(), json!(duration_secs));
            obj.insert("tokens_total".into(), json!(total_tok));
            obj.insert("estimated_cost_usd".into(), json!(cost));
        }
        page.push(row);
    }

    json!({
        "version": 1,
        "status": "ok",
        "now": now,
        "watermark": watermark,
        "summary": {
            "active_graphs": active_graphs,
            "active_tasks": active_tasks,
            "total_active": active_graphs.saturating_add(active_tasks),
            "total_matched": total_matched,
            "returned": page.len(),
            "page_total_tokens": page_total_tokens,
            "page_total_cost_usd": if page_total_tokens > 0 { json!(page_total_cost_usd) } else { Value::Null },
            "page_total_duration_secs": page_total_duration_secs,
        },
        "items": page,
    })
}

fn usage_json_for_agents(
    st: &DaemonState,
    agents: &[(String, Option<String>)],
    since_ts: i64,
    model_hint: &str,
) -> Value {
    let tokens = st
        .store
        .sum_task_usage_tokens(agents, since_ts)
        .unwrap_or_default();
    let total = tokens
        .input_tokens
        .saturating_add(tokens.output_tokens)
        .saturating_add(tokens.cache_creation_input_tokens)
        .saturating_add(tokens.cache_read_input_tokens);
    let cost = if total > 0 {
        Some(crate::convergence_metrics::estimate_tokens_cost_usd(
            model_hint,
            tokens.input_tokens,
            tokens.output_tokens,
            tokens.cache_creation_input_tokens,
            tokens.cache_read_input_tokens,
        ))
    } else {
        None
    };
    json!({
        "total_tokens": total,
        "input_tokens": tokens.input_tokens,
        "output_tokens": tokens.output_tokens,
        "cache_creation_tokens": tokens.cache_creation_input_tokens,
        "cache_read_tokens": tokens.cache_read_input_tokens,
        "estimated_cost_usd": cost,
    })
}

fn build_reconstructed_timeline(graph: &NativeGraphRecord) -> Vec<Value> {
    // Tuple de tri déterministe (P1-8) : (ts, priority, step_id, iteration, label, kind, state, estimated)
    type Ev = (i64, u8, String, u8, String, String, Option<String>, bool);
    let mut events: Vec<Ev> = Vec::new();
    events.push((
        graph.created_at,
        0,
        String::new(),
        0,
        format!(
            "Graphe créé ({} étape{})",
            graph.steps.len(),
            if graph.steps.len() > 1 { "s" } else { "" }
        ),
        "graph_created".to_string(),
        Some("running".to_string()),
        false,
    ));

    for step in &graph.steps {
        if let Some(ts) = step.started_at {
            events.push((
                ts,
                1,
                step.step_id.clone(),
                0,
                format!("Étape {} démarrée", step.step_id),
                "step_started".to_string(),
                Some("running".to_string()),
                false,
            ));
        }
        if let Some(cs) = step.convergence_state.as_ref() {
            for it in &cs.iterations {
                if let Some(ts) = it.started_at {
                    let tier_txt = if it.tier > 0 {
                        format!(" · palier {}", it.tier)
                    } else {
                        String::new()
                    };
                    events.push((
                        ts,
                        2,
                        step.step_id.clone(),
                        it.iteration,
                        format!(
                            "Étape {} · itération {}/{}{tier_txt}",
                            step.step_id,
                            it.iteration,
                            cs.total_max_iterations.max(cs.max_iterations)
                        ),
                        "iteration_started".to_string(),
                        Some("running".to_string()),
                        false,
                    ));
                }
                if let Some(ts) = it.finished_at {
                    let gate_txt = match (it.gate_passed, it.gate_exit_code) {
                        (Some(true), Some(code)) => format!(" · gate OK (exit {code})"),
                        (Some(false), Some(code)) => format!(" · gate échec (exit {code})"),
                        (Some(false), None) if it.gate_timed_out => " · gate timeout".to_string(),
                        _ => String::new(),
                    };
                    let verdict_txt = it
                        .verdict
                        .as_deref()
                        .map(|v| format!(" · verdict {v}"))
                        .unwrap_or_default();
                    events.push((
                        ts,
                        5,
                        step.step_id.clone(),
                        it.iteration,
                        format!(
                            "Étape {} · fin itération {}{gate_txt}{verdict_txt}",
                            step.step_id, it.iteration
                        ),
                        "iteration_finished".to_string(),
                        Some("running".to_string()),
                        false,
                    ));
                }
            }
            if !cs.escalation_candidates.is_empty() {
                let ts = step.finished_at.unwrap_or(graph.updated_at);
                events.push((
                    ts,
                    6,
                    step.step_id.clone(),
                    cs.current_iteration,
                    format!(
                        "Étape {} · escalade Best-of-{} (non datée individuellement)",
                        step.step_id,
                        cs.escalation_candidates.len()
                    ),
                    "escalation_candidate".to_string(),
                    Some("running".to_string()),
                    true,
                ));
            }
        }
        if let Some(ms) = step.map_state.as_ref() {
            for item in &ms.items {
                if let Some(ts) = item.started_at {
                    events.push((
                        ts,
                        3,
                        step.step_id.clone(),
                        (item.index + 1).min(255) as u8,
                        format!("Étape {} · Map #{} démarré", step.step_id, item.index + 1),
                        "map_item_started".to_string(),
                        Some("running".to_string()),
                        false,
                    ));
                }
                if let Some(ts) = item.finished_at {
                    events.push((
                        ts,
                        4,
                        step.step_id.clone(),
                        (item.index + 1).min(255) as u8,
                        format!(
                            "Étape {} · Map #{} ({})",
                            step.step_id,
                            item.index + 1,
                            item.state
                        ),
                        "map_item_finished".to_string(),
                        Some("running".to_string()),
                        false,
                    ));
                }
            }
        }
        if let Some(ts) = step.finished_at {
            events.push((
                ts,
                8,
                step.step_id.clone(),
                0,
                format!("Étape {} · {}", step.step_id, step.state),
                "step_finished".to_string(),
                Some(step.state.clone()),
                false,
            ));
        }
    }

    for (key, entry) in &graph.blackboard {
        events.push((
            entry.updated_at,
            7,
            entry.updated_by_step.clone(),
            0,
            format!(
                "Tableau noir `{key}` écrit par {} (dernière écriture)",
                entry.updated_by_step
            ),
            "blackboard_write".to_string(),
            None,
            false,
        ));
    }

    if let Some(fin_ts) = derive_graph_finished_at(graph) {
        events.push((
            fin_ts,
            9,
            String::new(),
            0,
            format!("Graphe terminé : {}", graph.state),
            "graph_finished".to_string(),
            Some(graph.state.clone()),
            false,
        ));
    }

    events.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| a.3.cmp(&b.3))
    });

    events
        .into_iter()
        .enumerate()
        .map(
            |(seq, (ts, priority, step_id, iteration, label, kind, ev_state, estimated))| {
                json!({
                    "seq": seq,
                    "ts": ts,
                    "priority": priority,
                    "kind": kind,
                    "step_id": if step_id.is_empty() { Value::Null } else { json!(step_id) },
                    "iteration": if iteration == 0 { Value::Null } else { json!(iteration) },
                    "state": ev_state,
                    "label": label,
                    "estimated": estimated,
                })
            },
        )
        .collect()
}

enum ResolvedActivityTarget {
    Graph(NativeGraphRecord),
    Task(crate::delegation::Task),
}

fn ambiguous_prefix_failure(kind: &str, prefix: &str, candidates: Vec<String>) -> Value {
    json!({
        "version": 1,
        "status": "refused",
        "code": "ambiguous_prefix",
        "message": format!("Préfixe '{prefix}' ambigu ({} correspondances {kind}). Précisez davantage de caractères.", candidates.len()),
        "candidates": candidates,
    })
}

fn resolve_graph_by_id_or_prefix(
    store: &crate::delegation::DelegationStore,
    raw_id: &str,
) -> Result<Option<NativeGraphRecord>, Value> {
    let trimmed = raw_id.trim();
    if let Ok(Some(graph)) = store.get_graph(trimmed) {
        return Ok(Some(graph));
    }
    let hex_part = trimmed.strip_prefix("graph-").unwrap_or(trimmed);
    if hex_part.len() < 6 {
        return Ok(None);
    }
    let prefix = if trimmed.starts_with("graph-") {
        trimmed.to_string()
    } else if hex_part.chars().all(|c| c.is_ascii_hexdigit()) {
        format!("graph-{trimmed}")
    } else {
        trimmed.to_string()
    };
    let matches = store.find_graphs_by_prefix(&prefix, 6).unwrap_or_default();
    match matches.len() {
        0 => Ok(None),
        1 => Ok(matches.into_iter().next()),
        _ => {
            let candidates = matches.into_iter().map(|g| g.graph_id).collect();
            Err(ambiguous_prefix_failure("graphe", trimmed, candidates))
        }
    }
}

fn resolve_task_by_id_or_prefix(
    store: &crate::delegation::DelegationStore,
    raw_id: &str,
) -> Result<Option<crate::delegation::Task>, Value> {
    let trimmed = raw_id.trim();
    if let Ok(Some(task)) = store.get(trimmed) {
        return Ok(Some(task));
    }
    if trimmed.len() < 6 {
        return Ok(None);
    }
    let matches = store.find_tasks_by_prefix(trimmed, 6).unwrap_or_default();
    match matches.len() {
        0 => Ok(None),
        1 => Ok(matches.into_iter().next()),
        _ => {
            let candidates = matches.into_iter().map(|t| t.task_id).collect();
            Err(ambiguous_prefix_failure("tâche", trimmed, candidates))
        }
    }
}

/// Lecture détaillée (humain local uniquement) d'un graphe ou d'une tâche (`bridget ui`, Spec 319).
/// Accepte un identifiant complet ou un préfixe court (>= 6 caractères hex) ainsi que `kind = "auto"`.
pub(super) fn handle_activity_detail(
    conn: &str,
    kind: &str,
    id: &str,
    state: &Arc<Mutex<DaemonState>>,
) -> Value {
    let st = state.lock().recover_poison();
    if let Err(refusal) = require_local_control_principal(&st, conn) {
        return refusal;
    }
    let resolved = match kind {
        "graph" => match resolve_graph_by_id_or_prefix(&st.delegation_store, id) {
            Ok(Some(g)) => ResolvedActivityTarget::Graph(g),
            Ok(None) => return graph_failure("graph_not_found", "Graphe introuvable."),
            Err(refusal) => return refusal,
        },
        "task" => match resolve_task_by_id_or_prefix(&st.delegation_store, id) {
            Ok(Some(t)) => ResolvedActivityTarget::Task(t),
            Ok(None) => return graph_failure("task_not_found", "Tâche introuvable."),
            Err(refusal) => return refusal,
        },
        "auto" => {
            let trimmed = id.trim();
            if trimmed.starts_with("graph-") {
                match resolve_graph_by_id_or_prefix(&st.delegation_store, trimmed) {
                    Ok(Some(g)) => ResolvedActivityTarget::Graph(g),
                    Ok(None) => return graph_failure("graph_not_found", "Graphe introuvable."),
                    Err(refusal) => return refusal,
                }
            } else {
                match resolve_task_by_id_or_prefix(&st.delegation_store, trimmed) {
                    Ok(Some(t)) => ResolvedActivityTarget::Task(t),
                    Err(refusal) => return refusal,
                    Ok(None) => {
                        match resolve_graph_by_id_or_prefix(&st.delegation_store, trimmed) {
                            Ok(Some(g)) => ResolvedActivityTarget::Graph(g),
                            Ok(None) => {
                                return graph_failure("not_found", "Graphe ou tâche introuvable.");
                            }
                            Err(refusal) => return refusal,
                        }
                    }
                }
            }
        }
        _ => {
            return graph_failure(
                "invalid_activity_kind",
                "Le type d'activité doit être 'graph', 'task' ou 'auto'.",
            );
        }
    };
    match resolved {
        ResolvedActivityTarget::Graph(graph) => {
            let base = graph_view(&graph);
            let mut all_agents: Vec<(String, Option<String>)> = Vec::new();
            let mut step_agents_list: Vec<Vec<(String, Option<String>)>> =
                Vec::with_capacity(graph.steps.len());
            let mut primary_model = String::new();
            for step in &graph.steps {
                let agents = collect_step_usage_agents(&st, step);
                all_agents.extend(agents.iter().cloned());
                step_agents_list.push(agents);
                if primary_model.is_empty()
                    && let Some(m) = step.delegation.model.as_deref().filter(|m| !m.is_empty())
                {
                    primary_model = m.to_string();
                }
            }
            // Une seule lecture SQL groupée des tokens pour tout le graphe (P2-4)
            let usage_map = st
                .store
                .usage_map_for_agents(&all_agents, graph.created_at)
                .unwrap_or_default();
            let sum_from_map = |agents: &[(String, Option<String>)], model_hint: &str| -> Value {
                let mut seen = BTreeSet::new();
                let mut tok = bridget_transport::protocol::UsageTokens::default();
                for (a, _) in agents {
                    if !seen.insert(a.as_str()) {
                        continue;
                    }
                    if let Some(u) = usage_map.get(a) {
                        tok.input_tokens = tok.input_tokens.saturating_add(u.input_tokens);
                        tok.output_tokens = tok.output_tokens.saturating_add(u.output_tokens);
                        tok.cache_creation_input_tokens = tok
                            .cache_creation_input_tokens
                            .saturating_add(u.cache_creation_input_tokens);
                        tok.cache_read_input_tokens = tok
                            .cache_read_input_tokens
                            .saturating_add(u.cache_read_input_tokens);
                    }
                }
                let total = tok
                    .input_tokens
                    .saturating_add(tok.output_tokens)
                    .saturating_add(tok.cache_creation_input_tokens)
                    .saturating_add(tok.cache_read_input_tokens);
                let cost = if total > 0 {
                    Some(crate::convergence_metrics::estimate_tokens_cost_usd(
                        model_hint,
                        tok.input_tokens,
                        tok.output_tokens,
                        tok.cache_creation_input_tokens,
                        tok.cache_read_input_tokens,
                    ))
                } else {
                    None
                };
                json!({
                    "total_tokens": total,
                    "input_tokens": tok.input_tokens,
                    "output_tokens": tok.output_tokens,
                    "cache_creation_tokens": tok.cache_creation_input_tokens,
                    "cache_read_tokens": tok.cache_read_input_tokens,
                    "estimated_cost_usd": cost,
                })
            };

            let mut enriched_steps: Vec<Value> = Vec::with_capacity(graph.steps.len());
            for (step, agents) in graph.steps.iter().zip(step_agents_list.iter()) {
                let step_model = step.delegation.model.clone().unwrap_or_default();
                let step_usage = sum_from_map(agents, &step_model);
                let linked_task = step
                    .task_id
                    .as_deref()
                    .and_then(|tid| st.delegation_store.get(tid).ok().flatten());
                let step_engine = step
                    .delegation
                    .engine
                    .as_deref()
                    .map(super::native_delegation::normalize_engine_family)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or_else(|| linked_task.as_ref().map(infer_engine_from_task));
                let resolved_model = step.delegation.model.clone().or_else(|| {
                    linked_task
                        .as_ref()
                        .and_then(|t| extract_task_model_prompt_machine(t).0)
                });
                let resolved_machine = step.delegation.machine_id.clone().or_else(|| {
                    linked_task
                        .as_ref()
                        .and_then(|t| extract_task_model_prompt_machine(t).2)
                });
                let exit_conditions = json!({
                    "when": step.when,
                    "when_outcomes": step.when_outcomes,
                    "on_failure": graph.on_failure,
                    "convergence": step.convergence.as_ref().map(|cfg| {
                        let cs = step.convergence_state.as_ref();
                        json!({
                            "target_verdict": "approve",
                            "max_iterations": cfg.max_iterations,
                            "total_max_iterations": cs.map(|c| c.total_max_iterations.max(c.max_iterations)).unwrap_or(cfg.max_iterations),
                            "stop_on_stagnation": cfg.stop_on_stagnation,
                            "has_gate": cfg.gate.is_some(),
                            "gate_argv": cfg.gate.as_ref().map(|g| g.argv.clone()),
                            "has_escalation": cfg.escalation.is_some(),
                            "escalation_candidates": cfg.escalation.as_ref().map(|e| e.candidates),
                            "different_provider": cfg.different_provider,
                            "actual_outcome": cs.and_then(|c| c.outcome.clone()),
                            "stagnation_saved_iterations": cs.map(|c| c.stagnation_saved_iterations).unwrap_or(0),
                        })
                    }),
                });
                enriched_steps.push(json!({
                    "step_id": step.step_id,
                    "depends_on": step.depends_on,
                    "when": step.when,
                    "when_outcomes": step.when_outcomes,
                    "model_tier": step.model_tier,
                    "blackboard_reads": step.blackboard_reads,
                    "blackboard_writes": step.blackboard_writes,
                    "state": step.state,
                    "task_id": step.task_id,
                    "engine": step_engine,
                    "model": resolved_model,
                    "effort": step.delegation.effort,
                    "machine_id": resolved_machine,
                    "posture": step.delegation.posture,
                    "cwd": step.delegation.cwd,
                    "task_prompt_excerpt": truncate_chars(&step.delegation.task, 4000),
                    "error": projected_graph_step_error(step),
                    "error_detail": projected_graph_step_detail(step),
                    "factual_summary": step.factual_summary,
                    "result_excerpt": step.result_excerpt.as_deref().map(|r| truncate_chars(r, 4000)),
                    "convergence": step.convergence_state,
                    "map": step.map_state,
                    "exit_conditions": exit_conditions,
                    "usage": step_usage,
                    "roadmap_ref": step.delegation.roadmap_ref.as_ref().or(graph.roadmap_ref.as_ref()),
                    "started_at": step.started_at,
                    "finished_at": step.finished_at,
                }));
            }

            let graph_usage = sum_from_map(&all_agents, &primary_model);
            let timeline = build_reconstructed_timeline(&graph);
            let project = graph
                .communication_project
                .as_ref()
                .and_then(|p| short_project_name(&p.root))
                .or_else(|| {
                    graph
                        .steps
                        .first()
                        .and_then(|s| short_project_name(&s.delegation.cwd))
                });
            let mut detail = base;
            if let Some(obj) = detail.as_object_mut() {
                obj.insert("owner".into(), json!(graph.owner));
                obj.insert("project".into(), json!(project));
                obj.insert("is_active".into(), json!(graph.state == "running"));
                obj.insert("created_at".into(), json!(graph.created_at));
                obj.insert("updated_at".into(), json!(graph.updated_at));
                obj.insert(
                    "finished_at".into(),
                    json!(derive_graph_finished_at(&graph)),
                );
                obj.insert("topological_order".into(), json!(graph.topological_order));
                obj.insert("steps".into(), json!(enriched_steps));
                obj.insert("usage".into(), graph_usage);
                obj.insert("timeline_reconstructed".into(), json!(true));
                obj.insert("timeline".into(), json!(timeline));
            }
            json!({
                "version": 1,
                "status": "ok",
                "kind": "graph",
                "resolved_id": graph.graph_id,
                "graph": detail,
            })
        }
        ResolvedActivityTarget::Task(task) => {
            let graph_link = st
                .delegation_store
                .task_graph_link(&task.task_id)
                .ok()
                .flatten()
                .map(|(graph_id, step_id)| json!({ "graph_id": graph_id, "step_id": step_id }));
            let engine = infer_engine_from_task(&task);
            let (model, prompt, machine_id) = extract_task_model_prompt_machine(&task);
            let model_hint = model.as_deref().unwrap_or("");
            let agents = if task.child.is_empty() {
                Vec::new()
            } else {
                vec![(task.child.clone(), task.child_instance.clone())]
            };
            let usage = usage_json_for_agents(&st, &agents, task.created_at, model_hint);
            let is_active = !task.terminal();
            let phases = json!([
                { "id": "admitted", "label": "Admise", "status": "done", "ts": task.created_at },
                {
                    "id": "working",
                    "label": "En cours",
                    "status": if matches!(task.state.as_str(), "queued" | "admitted") {
                        "pending"
                    } else if is_active {
                        "active"
                    } else {
                        "done"
                    },
                    "ts": task.started_at,
                },
                {
                    "id": "terminal",
                    "label": if task.state == "failed" {
                        "Échec"
                    } else if task.state == "cancelled" {
                        "Annulée"
                    } else {
                        "Terminée"
                    },
                    "status": if task.state == "result_available" {
                        "done"
                    } else if task.state == "failed" {
                        "failed"
                    } else if task.state == "cancelled" {
                        "cancelled"
                    } else {
                        "pending"
                    },
                    "ts": task.completed_at,
                }
            ]);
            json!({
                "version": 1,
                "status": "ok",
                "kind": "task",
                "resolved_id": task.task_id,
                "task": {
                    "task_id": task.task_id,
                    "title": first_line_title(&prompt, &task.task_id),
                    "state": task.state,
                    "phase_label": task_phase_label(&task.state),
                    "is_active": is_active,
                    "holds_slot": task.holds_slot(),
                    "owner": task.owner,
                    "parent_task_id": task.parent_task_id,
                    "graph_link": graph_link,
                    "roadmap_ref": task.roadmap_ref,
                    "engine": engine,
                    "model": model,
                    "service_tier": task.service_tier,
                    "posture": task.effective_posture,
                    "machine_id": machine_id,
                    "cwd": task.cwd,
                    "project": short_project_name(&task.cwd),
                    "created_at": task.created_at,
                    "started_at": task.started_at,
                    "updated_at": task.updated_at.max(task.created_at),
                    "completed_at": task.completed_at,
                    "reply_timeout": task.reply_timeout,
                    "rounds": task.round_no(),
                    "phases": phases,
                    "usage": usage,
                    "prompt_excerpt": truncate_chars(&prompt, 4000),
                    "result_excerpt": task.result.as_deref().map(|r| truncate_chars(r, 4000)),
                    "error": task.error,
                }
            })
        }
    }
}

fn candidate_is_terminal(phase: &str) -> bool {
    matches!(phase, "approved" | "rejected" | "failed" | "cancelled")
}

fn map_item_is_terminal(state: &str) -> bool {
    matches!(state, "completed" | "failed" | "cancelled" | "skipped")
}

fn map_items_failure_summary(items: &[NativeGraphMapItemRecord]) -> String {
    let (mut failed, mut skipped, mut cancelled) = (0, 0, 0);
    for item in items {
        match item.state.as_str() {
            "failed" => failed += 1,
            "skipped" => skipped += 1,
            "cancelled" => cancelled += 1,
            _ => {}
        }
    }
    let base = format!("map_items_failed:{failed}/{}", items.len());
    match (skipped, cancelled) {
        (0, 0) => base,
        (s, 0) => format!("{base} (skipped={s})"),
        (0, c) => format!("{base} (cancelled={c})"),
        (s, c) => format!("{base} (skipped={s}, cancelled={c})"),
    }
}

fn joined_verification_error(step: &NativeGraphStepRecord) -> Option<String> {
    let code = step
        .error
        .as_deref()?
        .strip_prefix("convergence_verify_failed:")?
        .split(':')
        .next()?;
    let sha = step.joined_commit.as_deref()?;
    if !matches!(
        code,
        "workspace_base_unavailable" | "expected_base_commit_mismatch" | "base_commit_not_found"
    ) || !is_valid_git_sha40(sha)
        || step
            .convergence_state
            .as_ref()?
            .last_producer_commit
            .as_deref()
            != Some(sha)
    {
        return None;
    }
    let host = &step.joined_placement.as_ref()?.machine_id;
    let target = step
        .convergence
        .as_ref()
        .and_then(|c| strict_producer_machine(&c.verify));
    let advice = match target {
        Some(machine) if machine != host => format!(
            "Le vérificateur est imposé sur {machine}. Vérifiez que le dépôt source du parent peut fournir cette révision. Si la cible est obligatoire, conservez-la. Sinon, pour un futur graphe, laissez libres verify.machine_id et verify.pin.machine_id."
        ),
        _ => "Vérifiez la référence de jonction et la correspondance du projet sur cette machine."
            .to_owned(),
    };
    Some(format!(
        "convergence_verify_failed:{code}: vérifiez le commit de jonction {sha} sur {host}. {advice} Conservez les résultats des lots. Ne rejouez pas le graphe."
    ))
}

fn projected_graph_step_detail(step: &NativeGraphStepRecord) -> Option<Value> {
    if step
        .error
        .as_deref()
        .is_some_and(super::native_delegation::workspace_trust_failure)
    {
        return Some(json!({
            "scope": "this_step",
            "code": bridget_transport::acp::WORKSPACE_TRUST_REQUIRED,
            "next_action": super::native_delegation::WORKSPACE_TRUST_GUIDANCE,
        }));
    }
    let mut detail = step.error_detail.clone()?;
    if detail["admission"]["state"] == "not_recorded"
        && let Some(message) = joined_verification_error(step)
    {
        // La clé interne du vérificateur ne permet pas de reprendre le graphe.
        detail["admission"]["recovery"] = json!(message);
        if detail["recovery"].is_string() {
            detail["recovery"] = json!(message);
        }
    }
    Some(detail)
}

fn projected_graph_step_error(step: &NativeGraphStepRecord) -> Option<std::borrow::Cow<'_, str>> {
    let error = step.error.as_deref()?;
    // Corriger aussi le conseil des anciens graphes sans réécrire leurs reçus.
    if let Some(message) = joined_verification_error(step) {
        return Some(message.into());
    }
    // Les graphes terminés avant la correction gardent leur reçu d’origine.
    if error.starts_with("map_items_failed:")
        && let Some(map) = &step.map_state
        && map
            .items
            .iter()
            .all(|item| map_item_is_terminal(&item.state))
    {
        return Some(map_items_failure_summary(&map.items).into());
    }
    Some(error.into())
}

/// Finalise une étape Map-Reduce dès que tous ses éléments sont terminaux et produit
/// un extrait agrégé lisible pour les étapes aval (`reduce`).
pub(crate) fn finalize_map_step_if_done(step: &mut NativeGraphStepRecord, now: i64) -> bool {
    let Some(ms) = step.map_state.as_ref() else {
        return false;
    };
    if !ms.items.iter().all(|it| map_item_is_terminal(&it.state)) {
        return false;
    }
    let total = ms.items.len();
    let mut completed = 0usize;
    let mut cancelled = 0usize;
    let mut lines = Vec::with_capacity(total);
    let mut first_task_id: Option<String> = None;
    for item in &ms.items {
        if first_task_id.is_none() && item.task_id.is_some() {
            first_task_id = item.task_id.clone();
        }
        match item.state.as_str() {
            "completed" => completed += 1,
            "cancelled" => cancelled += 1,
            _ => {}
        }
        let detail = item
            .result_excerpt
            .as_deref()
            .or(item.error.as_deref())
            .unwrap_or("")
            .replace('\n', " ");
        let clipped_detail: String = detail.chars().take(200).collect();
        let clipped_item: String = item.item.chars().take(120).collect();
        lines.push(format!(
            "[{}/{total}] {clipped_item} : {} | {clipped_detail}",
            item.index.saturating_add(1),
            item.state
        ));
    }
    let summary: String = lines.join("\n").chars().take(4096).collect();
    step.result_excerpt = Some(summary);
    if step.task_id.is_none() {
        step.task_id = first_task_id;
    }
    step.finished_at = Some(now);
    if completed == total {
        step.state = "completed".into();
        step.error = None;
    } else if cancelled == total {
        step.state = "cancelled".into();
        step.error = Some("map_cancelled".into());
    } else {
        step.state = "failed".into();
        step.error = Some(map_items_failure_summary(&ms.items));
    }
    true
}

pub(crate) fn apply_map_item_completed(
    graph: &mut NativeGraphRecord,
    idx: usize,
    item_index: usize,
    raw_result: Option<&str>,
    keep_warm: bool,
    now: i64,
) {
    let slot_id = {
        let Some(ms) = graph.steps[idx].map_state.as_mut() else {
            return;
        };
        let Some(item) = ms.items.get_mut(item_index) else {
            return;
        };
        item.state = "completed".into();
        item.finished_at = Some(now);
        item.error = None;
        item.result_excerpt = raw_result.map(|r| r.chars().take(400).collect());
        item.worker_slot
    };
    if let Some(sid) = slot_id
        && let Some(ms) = graph.steps[idx].map_state.as_mut()
        && let Some(slot) = ms.worker_slots.iter_mut().find(|s| s.slot_id == sid)
    {
        slot.busy = false;
        slot.rounds_completed = slot.rounds_completed.saturating_add(1);
        // Borne native de 8 rondes par tâche : renouveler proprement avant la limite.
        if !ms.reuse_workers || !keep_warm || slot.rounds_completed >= 7 {
            slot.task_id = None;
        }
    }
    if let Some(raw) = raw_result {
        apply_blackboard_updates(graph, idx, raw, now);
    }
    finalize_map_step_if_done(&mut graph.steps[idx], now);
}

/// Un élément dont la mission n'a jamais démarré (`remote_start_failed`, aucun commit)
/// n'a rien produit : le remettre en file sous une clé neuve plutôt que faire échouer
/// tout le map (incident Sentinelles 3D du 10/12/2026, worker redémarré au lancement).
fn requeue_map_item_after_start_failure(
    graph: &mut NativeGraphRecord,
    idx: usize,
    item_index: usize,
    task: &crate::delegation::Task,
    now: i64,
) -> bool {
    let start_failed = task.error.as_deref().is_some_and(|e| {
        e.starts_with("remote_start_failed")
            && !super::native_delegation::workspace_trust_failure(e)
    });
    let produced = task.mission_issued_at.is_some()
        || task
            .workspace
            .as_ref()
            .is_some_and(|ws| ws.commit_count.unwrap_or(0) > 0 || ws.dirty == Some(true));
    if !start_failed || produced {
        return false;
    }
    let Some(ms) = graph.steps[idx].map_state.as_mut() else {
        return false;
    };
    let Some(it) = ms.items.get_mut(item_index) else {
        return false;
    };
    if it.admission_retries as usize >= MAP_ITEM_ADMISSION_RETRY_DELAYS_SECS.len() {
        return false;
    }
    let delay = MAP_ITEM_ADMISSION_RETRY_DELAYS_SECS[it.admission_retries as usize];
    it.admission_retries += 1;
    it.key_generation += 1;
    it.state = "pending".into();
    it.task_id = None;
    it.started_at = None;
    it.retry_after = Some(now + delay);
    it.error = Some(format!(
        "start_retry_scheduled:{} (reprise {}/{} dans {delay} s)",
        task.error.as_deref().unwrap_or("remote_start_failed"),
        it.admission_retries,
        MAP_ITEM_ADMISSION_RETRY_DELAYS_SECS.len()
    ));
    if let Some(slot_id) = it.worker_slot.take()
        && let Some(slot) = ms.worker_slots.iter_mut().find(|s| s.slot_id == slot_id)
    {
        slot.busy = false;
        slot.task_id = None;
    }
    true
}

pub(crate) fn apply_map_item_failed(
    graph: &mut NativeGraphRecord,
    idx: usize,
    item_index: usize,
    cancelled: bool,
    error: Option<String>,
    now: i64,
) {
    let Some(ms) = graph.steps[idx].map_state.as_mut() else {
        return;
    };
    let slot_id = if let Some(item) = ms.items.get_mut(item_index) {
        item.state = if cancelled {
            "cancelled".into()
        } else {
            "failed".into()
        };
        item.finished_at = Some(now);
        item.error = error.or_else(|| {
            Some(if cancelled {
                "task_cancelled".into()
            } else {
                "map_item_failed".into()
            })
        });
        item.worker_slot
    } else {
        None
    };
    if let Some(sid) = slot_id
        && let Some(slot) = ms.worker_slots.iter_mut().find(|s| s.slot_id == sid)
    {
        slot.busy = false;
        slot.task_id = None;
    }
    if ms.fail_fast {
        for other in &mut ms.items {
            if other.state == "pending" {
                other.state = "skipped".into();
                other.finished_at = Some(now);
                other.error = Some("map_fail_fast".into());
            }
        }
    }
    finalize_map_step_if_done(&mut graph.steps[idx], now);
}

fn sync_map_step_from_tasks(
    st: &DaemonState,
    graph: &mut NativeGraphRecord,
    idx: usize,
    now: i64,
) -> (bool, Vec<String>) {
    let running_items: Vec<(usize, String, u32)> = graph.steps[idx]
        .map_state
        .as_ref()
        .map(|ms| {
            ms.items
                .iter()
                .filter(|it| it.state == "running")
                .filter_map(|it| {
                    it.task_id
                        .as_ref()
                        .map(|tid| (it.index, tid.clone(), it.expected_round))
                })
                .collect()
        })
        .unwrap_or_default();

    let mut changed = false;
    let mut to_cancel = Vec::new();
    for (item_index, task_id, expected_round) in running_items {
        let Ok(Some(task)) = st.delegation_store.get(&task_id) else {
            continue;
        };
        match task.state.as_str() {
            "result_available"
                if task.round >= expected_round
                    && super::native_delegation::workspace_report_ready(&task) =>
            {
                let keep_warm = task.idle_deadline_at.is_some_and(|dl| dl > now);
                apply_map_item_completed(
                    graph,
                    idx,
                    item_index,
                    task.result.as_deref(),
                    keep_warm,
                    now,
                );
                changed = true;
            }
            "failed" => {
                if !requeue_map_item_after_start_failure(graph, idx, item_index, &task, now) {
                    apply_map_item_failed(graph, idx, item_index, false, task.error.clone(), now);
                }
                changed = true;
            }
            "cancelled" => {
                apply_map_item_failed(
                    graph,
                    idx,
                    item_index,
                    true,
                    Some(cancelled_task_error(
                        &st.delegation_store,
                        &task_id,
                        "task_cancelled",
                    )),
                    now,
                );
                changed = true;
            }
            "queued"
                if super::native_delegation::task_admission_interrupted_before_prepared(
                    st, &task,
                )
                .unwrap_or(false) =>
            {
                apply_map_item_failed(
                    graph,
                    idx,
                    item_index,
                    false,
                    Some("coordinator_restarted_before_prepared".into()),
                    now,
                );
                to_cancel.push(task_id);
                changed = true;
            }
            "queued" | "starting" if super::native_delegation::task_remote_start_stalled(&task) => {
                apply_map_item_failed(
                    graph,
                    idx,
                    item_index,
                    false,
                    task.error
                        .clone()
                        .or_else(|| Some("remote_start_failed".into())),
                    now,
                );
                to_cancel.push(task_id);
                changed = true;
            }
            _ => {}
        }
    }
    if graph.steps[idx].state == "running" && finalize_map_step_if_done(&mut graph.steps[idx], now)
    {
        changed = true;
    }
    (changed, to_cancel)
}

fn cancel_other_candidates(
    cs: &mut NativeGraphConvergenceState,
    keep_candidate: Option<u8>,
) -> Vec<String> {
    let mut to_cancel = Vec::new();
    for cand in &mut cs.escalation_candidates {
        if keep_candidate == Some(cand.candidate_id) || candidate_is_terminal(&cand.phase) {
            continue;
        }
        if let Some(ptid) = cand.producer_task_id.as_ref()
            && !to_cancel.contains(ptid)
        {
            to_cancel.push(ptid.clone());
        }
        if let Some(vtid) = cand.verifier_task_id.as_ref()
            && !to_cancel.contains(vtid)
        {
            to_cancel.push(vtid.clone());
        }
        cand.phase = "cancelled".into();
        cand.reason
            .get_or_insert_with(|| "cancelled_after_winner".into());
        cs.candidates_cancelled = cs.candidates_cancelled.saturating_add(1);
    }
    to_cancel
}

fn finalize_candidates_if_all_failed(step: &mut NativeGraphStepRecord, now: i64) {
    let Some(cs) = step.convergence_state.as_mut() else {
        return;
    };
    if step.state != "running" || cs.phase != "escalating_candidates" {
        return;
    }
    if cs.winning_candidate_id.is_none()
        && !cs.escalation_candidates.is_empty()
        && cs
            .escalation_candidates
            .iter()
            .all(|c| candidate_is_terminal(&c.phase))
    {
        cs.phase = "done".into();
        cs.outcome = Some("max_iterations_reached".into());
        step.state = "failed".into();
        step.finished_at = Some(now);
        step.error = Some(
            "escalation_best_of_n_all_rejected: aucun candidat parallèle d'escalade n'a été approuvé."
                .into(),
        );
    }
}

pub(crate) fn apply_escalation_candidate_producer_result(
    step: &mut NativeGraphStepRecord,
    candidate_id: u8,
    producer_commit: Option<String>,
    excerpt: Option<String>,
    fs: Value,
    now: i64,
) {
    let has_gate = step.convergence.as_ref().is_some_and(|c| c.gate.is_some());
    if let Some(cs) = step.convergence_state.as_mut()
        && let Some(cand) = cs
            .escalation_candidates
            .iter_mut()
            .find(|c| c.candidate_id == candidate_id)
    {
        if candidate_is_terminal(&cand.phase) {
            return;
        }
        cand.producer_commit = producer_commit;
        cand.result_excerpt = excerpt;
        cand.factual_summary = Some(fs);
        if has_gate {
            if cand.producer_commit.is_none() {
                cand.phase = "failed".into();
                cand.verdict = Some("gate_unavailable".into());
                cand.reason =
                    Some("commit Git attesté absent pour la porte déterministe du candidat".into());
            } else {
                cand.phase = "pending_gate".into();
            }
        } else {
            cand.phase = "pending_verify".into();
        }
    }
    finalize_candidates_if_all_failed(step, now);
}

pub(crate) fn apply_escalation_candidate_gate(
    step: &mut NativeGraphStepRecord,
    candidate_id: u8,
    outcome: crate::deterministic_gate::GateExecOutput,
    now: i64,
) {
    if let Some(cs) = step.convergence_state.as_mut()
        && let Some(cand) = cs
            .escalation_candidates
            .iter_mut()
            .find(|c| c.candidate_id == candidate_id)
    {
        if candidate_is_terminal(&cand.phase) {
            return;
        }
        cs.gate_runs = cs.gate_runs.saturating_add(1);
        if outcome.unavailable_reason.is_none()
            && outcome.passed
            && !outcome.timed_out
            && outcome.exit_code == Some(0)
        {
            cand.gate_passed = Some(true);
            cand.phase = "pending_verify".into();
        } else {
            cs.gate_failures = cs.gate_failures.saturating_add(1);
            if outcome.unavailable_reason.is_none() {
                cs.gate_saved_verifier_calls = cs.gate_saved_verifier_calls.saturating_add(1);
            }
            cand.gate_passed = Some(false);
            cand.verdict = Some(
                if outcome.unavailable_reason.is_some() {
                    "gate_unavailable"
                } else {
                    "gate_failed"
                }
                .into(),
            );
            cand.reason = outcome.unavailable_reason.or_else(|| {
                let txt = outcome.output_excerpt.trim();
                if txt.is_empty() {
                    Some(format!("porte en échec (code {:?})", outcome.exit_code))
                } else {
                    Some(txt.chars().take(400).collect())
                }
            });
            cand.phase = "rejected".into();
        }
    }
    finalize_candidates_if_all_failed(step, now);
}

/// Applique le verdict d'un vérificateur sur un candidat `Best-of-N`.
/// Dès le premier `Approve` (ou `Escalate`), clôt l'étape et renvoie les `task_id`
/// des autres candidats encore actifs à annuler immédiatement.
pub(crate) fn apply_escalation_candidate_verdict(
    step: &mut NativeGraphStepRecord,
    candidate_id: u8,
    parsed: ParsedVerdict,
    now: i64,
) -> Vec<String> {
    let mut to_cancel = Vec::new();
    let Some(cs) = step.convergence_state.as_mut() else {
        return to_cancel;
    };
    if cs.phase != "escalating_candidates" {
        return to_cancel;
    }
    let Some(pos) = cs
        .escalation_candidates
        .iter()
        .position(|c| c.candidate_id == candidate_id)
    else {
        return to_cancel;
    };
    if candidate_is_terminal(&cs.escalation_candidates[pos].phase) {
        return to_cancel;
    }
    match parsed {
        ParsedVerdict::Approve { reason } => {
            cs.escalation_candidates[pos].phase = "approved".into();
            cs.escalation_candidates[pos].verdict = Some("approve".into());
            cs.escalation_candidates[pos].reason = Some(reason);
            let win_ptid = cs.escalation_candidates[pos].producer_task_id.clone();
            let win_commit = cs.escalation_candidates[pos].producer_commit.clone();
            let win_excerpt = cs.escalation_candidates[pos].result_excerpt.clone();
            let win_fs = cs.escalation_candidates[pos].factual_summary.clone();
            to_cancel = cancel_other_candidates(cs, Some(candidate_id));
            cs.winning_candidate_id = Some(candidate_id);
            cs.producer_task_id = win_ptid.clone();
            cs.last_producer_commit = win_commit;
            cs.phase = "done".into();
            cs.outcome = Some("approved".into());
            step.state = "completed".into();
            step.finished_at = Some(now);
            step.error = None;
            step.task_id = win_ptid;
            step.result_excerpt = win_excerpt;
            step.factual_summary = win_fs;
            to_cancel
        }
        ParsedVerdict::Escalate { reason } => {
            cs.escalation_candidates[pos].phase = "rejected".into();
            cs.escalation_candidates[pos].verdict = Some("escalate".into());
            cs.escalation_candidates[pos].reason = Some(reason.clone());
            to_cancel = cancel_other_candidates(cs, Some(candidate_id));
            cs.phase = "done".into();
            cs.outcome = Some("escalated".into());
            step.state = "failed".into();
            step.finished_at = Some(now);
            step.error = Some(format!("convergence_escalated: {reason}"));
            to_cancel
        }
        ParsedVerdict::Revise { reason, .. } => {
            cs.escalation_candidates[pos].phase = "rejected".into();
            cs.escalation_candidates[pos].verdict = Some("revise".into());
            cs.escalation_candidates[pos].reason = Some(reason);
            finalize_candidates_if_all_failed(step, now);
            to_cancel
        }
        ParsedVerdict::Unparseable => {
            cs.escalation_candidates[pos].phase = "rejected".into();
            cs.escalation_candidates[pos].verdict = Some("unparseable".into());
            finalize_candidates_if_all_failed(step, now);
            to_cancel
        }
    }
}

fn sync_escalation_candidates_from_tasks(
    st: &DaemonState,
    step: &mut NativeGraphStepRecord,
    now: i64,
) -> (bool, Vec<String>) {
    let snapshots: Vec<(u8, String, Option<String>, Option<String>)> = step
        .convergence_state
        .as_ref()
        .map(|cs| {
            cs.escalation_candidates
                .iter()
                .map(|c| {
                    (
                        c.candidate_id,
                        c.phase.clone(),
                        c.producer_task_id.clone(),
                        c.verifier_task_id.clone(),
                    )
                })
                .collect()
        })
        .unwrap_or_default();

    let mut changed = false;
    let mut to_cancel = Vec::new();
    for (cid, phase, ptid, vtid) in snapshots {
        if step.state != "running" {
            break;
        }
        match phase.as_str() {
            "producing" => {
                let Some(tid) = ptid.as_deref() else { continue };
                let Ok(Some(task)) = st.delegation_store.get(tid) else {
                    continue;
                };
                match task.state.as_str() {
                    "result_available"
                        if super::native_delegation::workspace_report_ready(&task) =>
                    {
                        let fs = super::native_delegation::factual_summary(
                            &task,
                            task.result.as_ref().map(String::len),
                        );
                        let commit = task
                            .workspace
                            .as_ref()
                            .and_then(|ws| ws.head_commit.as_deref())
                            .filter(|sha| is_valid_git_sha40(sha))
                            .or_else(|| extract_commit_from_factual_summary(&fs))
                            .map(str::to_owned);
                        let excerpt = task
                            .result
                            .as_deref()
                            .map(|r| r.chars().take(MAX_DEP_EXCERPT_CHARS).collect());
                        apply_escalation_candidate_producer_result(
                            step, cid, commit, excerpt, fs, now,
                        );
                        changed = true;
                    }
                    "failed" | "cancelled" => {
                        if let Some(cs) = step.convergence_state.as_mut()
                            && let Some(c) = cs
                                .escalation_candidates
                                .iter_mut()
                                .find(|c| c.candidate_id == cid)
                        {
                            c.phase = task.state.clone();
                            c.reason = task.error.clone();
                        }
                        finalize_candidates_if_all_failed(step, now);
                        changed = true;
                    }
                    "queued"
                        if super::native_delegation::task_admission_interrupted_before_prepared(
                            st, &task,
                        )
                        .unwrap_or(false) =>
                    {
                        if let Some(cs) = step.convergence_state.as_mut()
                            && let Some(c) = cs
                                .escalation_candidates
                                .iter_mut()
                                .find(|c| c.candidate_id == cid)
                        {
                            c.phase = "failed".into();
                            c.reason = Some("coordinator_restarted_before_prepared".into());
                        }
                        to_cancel.push(tid.to_string());
                        finalize_candidates_if_all_failed(step, now);
                        changed = true;
                    }
                    "queued" | "starting"
                        if super::native_delegation::task_remote_start_stalled(&task) =>
                    {
                        if let Some(cs) = step.convergence_state.as_mut()
                            && let Some(c) = cs
                                .escalation_candidates
                                .iter_mut()
                                .find(|c| c.candidate_id == cid)
                        {
                            c.phase = "failed".into();
                            c.reason = task
                                .error
                                .clone()
                                .or_else(|| Some("remote_start_failed".into()));
                        }
                        to_cancel.push(tid.to_string());
                        finalize_candidates_if_all_failed(step, now);
                        changed = true;
                    }
                    _ => {}
                }
            }
            "verifying" => {
                let Some(tid) = vtid.as_deref() else { continue };
                let Ok(Some(task)) = st.delegation_store.get(tid) else {
                    continue;
                };
                match task.state.as_str() {
                    "result_available" => {
                        let parsed =
                            parse_convergence_verdict(task.result.as_deref().unwrap_or(""));
                        let cancelled = apply_escalation_candidate_verdict(step, cid, parsed, now);
                        to_cancel.extend(cancelled);
                        changed = true;
                    }
                    "failed" | "cancelled" => {
                        if let Some(cs) = step.convergence_state.as_mut()
                            && let Some(c) = cs
                                .escalation_candidates
                                .iter_mut()
                                .find(|c| c.candidate_id == cid)
                        {
                            c.phase = task.state.clone();
                            c.reason = task.error.clone();
                        }
                        finalize_candidates_if_all_failed(step, now);
                        changed = true;
                    }
                    "queued"
                        if super::native_delegation::task_admission_interrupted_before_prepared(
                            st, &task,
                        )
                        .unwrap_or(false) =>
                    {
                        if let Some(cs) = step.convergence_state.as_mut()
                            && let Some(c) = cs
                                .escalation_candidates
                                .iter_mut()
                                .find(|c| c.candidate_id == cid)
                        {
                            c.phase = "failed".into();
                            c.reason = Some("coordinator_restarted_before_prepared".into());
                        }
                        to_cancel.push(tid.to_string());
                        finalize_candidates_if_all_failed(step, now);
                        changed = true;
                    }
                    "queued" | "starting"
                        if super::native_delegation::task_remote_start_stalled(&task) =>
                    {
                        if let Some(cs) = step.convergence_state.as_mut()
                            && let Some(c) = cs
                                .escalation_candidates
                                .iter_mut()
                                .find(|c| c.candidate_id == cid)
                        {
                            c.phase = "failed".into();
                            c.reason = task
                                .error
                                .clone()
                                .or_else(|| Some("remote_start_failed".into()));
                        }
                        to_cancel.push(tid.to_string());
                        finalize_candidates_if_all_failed(step, now);
                        changed = true;
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
    (changed, to_cancel)
}

const TERMINAL_WORKSPACE_REPORT_GRACE_SECS: i64 = 15;

fn terminal_workspace_report_ready_or_expired(task: &crate::delegation::Task, now: i64) -> bool {
    super::native_delegation::workspace_report_ready(task)
        || task.cleanup_done
        || now.saturating_sub(task.completed_at.unwrap_or(task.updated_at))
            >= TERMINAL_WORKSPACE_REPORT_GRACE_SECS
}

const MAX_STEP_QUOTA_FAILOVERS: u8 = 2;

fn is_flex_tier_step(d: &AutoDelegateV2) -> bool {
    d.tier.is_some()
        && d.pin.is_none()
        && d.engine.as_deref().map(str::trim).unwrap_or("").is_empty()
        && d.connection_id
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
        && d.agent_type
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
        && d.model.as_deref().map(str::trim).unwrap_or("").is_empty()
}

fn task_produced_no_commit(task: &crate::delegation::Task) -> bool {
    let Some(ws) = task.workspace.as_ref() else {
        return true;
    };
    ws.head_commit
        .as_deref()
        .is_none_or(|h| h == ws.base_commit.as_str())
}

fn current_quota_failover_count(request_id: &str) -> u8 {
    split_failover_suffix(request_id).map_or(0, |(_, attempt)| attempt)
}

/// `base-qfb1` ou `base-qfb1-w2` : une attente de place ajoute `-wN` après le compteur.
fn split_failover_suffix(request_id: &str) -> Option<(&str, u8)> {
    let (base, tail) = request_id.rsplit_once("-qfb")?;
    let (count, wait) = tail.split_once("-w").unwrap_or((tail, "0"));
    wait.parse::<u16>().ok()?;
    Some((base, count.parse().ok()?))
}

fn next_quota_failover_request_id(request_id: &str, attempt: u8) -> String {
    let base = split_failover_suffix(request_id).map_or(request_id, |(base, _)| base);
    let suffix = format!("-qfb{attempt}");
    if base.len() + suffix.len() <= 128 {
        return format!("{base}{suffix}");
    }
    let keep = 128usize.saturating_sub(suffix.len());
    let boundary = base.floor_char_boundary(keep);
    format!("{}{suffix}", &base[..boundary])
}

/// Si une etape simple en mode flexible (`tier` sans `pin` ni fournisseur/modele fige)
/// echoue sur quota epuise (`usage_limit`) sans avoir produit de commit, la replace en
/// `waiting_dependencies` (au plus 2 fois) avec un nouveau `request_id` afin que le
/// routeur choisisse un autre fournisseur sain de la meme classe.
fn try_schedule_flex_step_quota_failover(
    step: &mut NativeGraphStepRecord,
    task: &crate::delegation::Task,
) -> bool {
    // Un pin souple (`strict=false`) autorise lui aussi un autre fournisseur sain.
    let soft_pinned = step.delegation.pin.as_ref().is_some_and(|p| !p.strict);
    if !is_quota_exhausted_verifier_failure(task.error.as_deref())
        || !(is_flex_tier_step(&step.delegation) || soft_pinned)
        || !task_produced_no_commit(task)
    {
        return false;
    }
    let base_req = if step.delegation.request_id.trim().is_empty() {
        step.step_id.as_str()
    } else {
        step.delegation.request_id.as_str()
    };
    let count = current_quota_failover_count(base_req);
    if count >= MAX_STEP_QUOTA_FAILOVERS {
        return false;
    }
    let next_attempt = count.saturating_add(1);
    step.delegation.request_id = next_quota_failover_request_id(base_req, next_attempt);
    if soft_pinned {
        let has_model_or_engine = step.delegation.engine.is_some()
            || step.delegation.model.is_some()
            || step
                .delegation
                .pin
                .as_ref()
                .is_some_and(|p| p.engine.is_some() || p.model.is_some());
        let has_host_or_conn = step.delegation.connection_id.is_some()
            || step.delegation.machine_id.is_some()
            || step
                .delegation
                .pin
                .as_ref()
                .is_some_and(|p| p.machine_id.is_some());
        if has_model_or_engine && has_host_or_conn {
            // D'abord relacher uniquement le compte / la machine en conservant le modele demande.
            step.delegation.connection_id = None;
            step.delegation.agent_type = None;
            step.delegation.machine_id = None;
            if let Some(ref mut pin) = step.delegation.pin {
                pin.machine_id = None;
                if pin.engine.is_none() && pin.model.is_none() {
                    step.delegation.pin = None;
                }
            }
        } else if has_model_or_engine && step.delegation.quota_fallback_authorized != Some(true) {
            // Jamais changer silencieusement de fournisseur/modele sur un pin moteur/modele
            // sans autorisation explicite `quota_fallback_authorized=true`.
            return false;
        } else {
            // Toute la flotte a deja ete essayee pour ce modele et la bascule est autorisee.
            step.delegation.engine = None;
            step.delegation.model = None;
            step.delegation.effort = None;
            step.delegation.connection_id = None;
            step.delegation.agent_type = None;
            step.delegation.pin = None;
        }
    }
    step.task_id = None;
    step.error = None;
    step.error_detail = None;
    step.factual_summary = None;
    step.finished_at = None;
    step.state = "waiting_dependencies".into();
    true
}

/// Vrai si l'agent n'a imposé ni moteur, ni modèle, ni compte, ni épinglage. L'étape
/// enregistrée porte ensuite le choix de Bridget ; seule la demande d'origine tranche.
fn requested_free_producer(graph: &NativeGraphRecord, step_id: &str) -> Option<AutoDelegateV2> {
    serde_json::from_slice::<DelegateGraphRequest>(&graph.canonical)
        .ok()?
        .steps
        .iter()
        .find(|step| step.step_id == step_id)
        .map(effective_producer)
        .filter(|d| {
            let blank = |v: &Option<String>| v.as_deref().is_none_or(|v| v.trim().is_empty());
            d.pin.is_none()
                && blank(&d.engine)
                && blank(&d.model)
                && blank(&d.connection_id)
                && blank(&d.agent_type)
        })
}

/// Lancement coupé par une liaison ou un service qui redémarre, à un moment où la
/// consigne n'a pas pu partir. Les étapes `remote_start` et `remote_release` en sont
/// exclues : sans réponse, l'agent distant a pu commencer.
fn is_interrupted_start_failure(err: Option<&str>) -> bool {
    let Some(code) = err.and_then(|code| code.strip_prefix("remote_start_failed")) else {
        return false;
    };
    if matches!(
        code,
        "" | ":origin_proof_unavailable"
            | ":origin_proof_busy"
            | ":origin_worker_unavailable"
            | ":origin_binding_unavailable"
    ) {
        return true;
    }
    let mut parts = code.trim_start_matches(':').splitn(2, ':');
    matches!(
        parts.next(),
        Some("remote_result_slot" | "remote_prepare" | "remote_workspace_prepare")
    ) && matches!(parts.next(), Some("WorkerUnavailable" | "StaleConnection"))
}

/// Attente de l'arrêt confirmé de l'agent d'origine avant toute relance.
const INTERRUPTED_START_STOP_GRACE_SECS: i64 = 120;

enum BeforeWork {
    /// Rien à relancer : l'étape suit son cours normal.
    Unchanged,
    /// L'arrêt de l'agent d'origine n'est pas encore confirmé.
    AwaitStop,
    /// Étape remise en attente ; la tâche citée reste à annuler.
    Requeued { cancel: Option<String> },
}

/// Relance une étape dont le lancement a été coupé avant la remise de sa consigne,
/// avec le même choix de modèle et de machine (inc-20261223-24ca5b84). Sinon,
/// relance ailleurs une étape au choix libre dont le premier producteur a été refusé
/// avant tout travail (modèle refusé, programme absent, quota épuisé) : au plus deux
/// fois, sous une clé neuve. Le modèle refusé est déjà écarté du routage.
fn try_requeue_free_step_before_work(
    st: &DaemonState,
    graph: &mut NativeGraphRecord,
    idx: usize,
    now: i64,
) -> BeforeWork {
    let step = &graph.steps[idx];
    let first_production = step.convergence_state.as_ref().is_none_or(|cs| {
        cs.phase == "producing"
            && cs.current_iteration == 1
            && cs.escalation_tier == 0
            && cs.last_producer_commit.is_none()
    });
    let Some(task) = step
        .task_id
        .as_deref()
        .and_then(|id| st.delegation_store.get(id).ok().flatten())
    else {
        return BeforeWork::Unchanged;
    };
    let refused = is_deterministic_verifier_engine_failure(task.error.as_deref())
        && !super::native_delegation::workspace_trust_failure(
            task.error.as_deref().unwrap_or_default(),
        );
    let exhausted = is_quota_exhausted_verifier_failure(task.error.as_deref());
    // Mission jamais remise, ou dossier isolé prouvé intact. Un dossier partagé ou un
    // rapport absent ne prouve rien : garder l'échec visible.
    let untouched = task.mission_issued_at.is_none()
        || (exhausted
            && task_produced_no_commit(&task)
            && task
                .workspace
                .as_ref()
                .is_some_and(|ws| ws.commit_count == Some(0) && ws.dirty == Some(false)));
    // Une branche nommée existe peut-être déjà : garder alors l'échec visible.
    let interrupted = is_interrupted_start_failure(task.error.as_deref())
        && task.mission_issued_at.is_none()
        && !matches!(
            step.delegation.workspace,
            Some(WorkspaceRequest::Worktree {
                branch: Some(_),
                ..
            })
        );
    // Jamais lancée mais restée en file : personne d'autre ne la reprendra.
    let stalled = interrupted && super::native_delegation::task_remote_start_stalled(&task);
    if first_production
        && interrupted
        && task.state == "failed"
        && !task.cleanup_done
        && task
            .completed_at
            .is_some_and(|at| now.saturating_sub(at) < INTERRUPTED_START_STOP_GRACE_SECS)
    {
        return BeforeWork::AwaitStop;
    }
    if !first_production
        || !(task.state == "failed" || stalled)
        || (interrupted && !stalled && !task.cleanup_done)
        || !(refused || exhausted || interrupted)
        || !untouched
        || !(stalled || terminal_workspace_report_ready_or_expired(&task, now))
    {
        return BeforeWork::Unchanged;
    }
    let requested = if interrupted {
        None
    } else {
        let Some(requested) = requested_free_producer(graph, &step.step_id) else {
            return BeforeWork::Unchanged;
        };
        Some(requested)
    };
    let attempts = current_quota_failover_count(&graph.steps[idx].delegation.request_id);
    if attempts >= MAX_STEP_QUOTA_FAILOVERS {
        return BeforeWork::Unchanged;
    }
    if interrupted {
        // Aucun tour n'a eu lieu : rendre la ronde comptée au lancement.
        let step = &graph.steps[idx];
        let frontier = step_is_frontier_launch(step.model_tier, 0, &step.delegation);
        let used = &mut graph.budget_usage;
        used.total_rounds_used = used.total_rounds_used.saturating_sub(1);
        if frontier {
            used.frontier_rounds_used = used.frontier_rounds_used.saturating_sub(1);
        }
    }
    let step = &mut graph.steps[idx];
    let base = if step.delegation.request_id.trim().is_empty() {
        step.step_id.clone()
    } else {
        step.delegation.request_id.clone()
    };
    step.delegation.request_id = next_quota_failover_request_id(&base, attempts + 1);
    if let Some(requested) = requested {
        step.delegation.engine = None;
        step.delegation.model = None;
        step.delegation.effort = requested.effort;
    }
    if let Some(cs) = step.convergence_state.as_mut() {
        cs.phase = "waiting".into();
        cs.producer_task_id = None;
        cs.iterations.clear();
    }
    if interrupted {
        // Laisser revenir les liaisons : deux relances immédiates seraient perdues.
        step.start_not_before = Some(now.saturating_add(20 * i64::from(attempts + 1)));
    }
    step.task_id = None;
    step.error = None;
    step.error_detail = None;
    step.factual_summary = None;
    step.started_at = None;
    step.finished_at = None;
    step.state = "waiting_dependencies".into();
    BeforeWork::Requeued {
        cancel: stalled.then_some(task.task_id),
    }
}

fn enrich_step_terminal_error(
    task: &crate::delegation::Task,
    fallback: impl FnOnce() -> String,
) -> String {
    let raw = task.error.clone().unwrap_or_else(fallback);
    if let Some((code, message)) = task.acp_prompt_timeout() {
        return format!("{message} ({code})");
    }
    if raw == "remote_execution_ended" {
        return "remote_execution_ended (processus enfant distant arrêté sur la machine worker ; commits et modifications du worktree conservés)".into();
    }
    raw
}

fn factual_summary_needs_workspace_refresh(
    summary: Option<&Value>,
    task: &crate::delegation::Task,
) -> bool {
    let report_now_available =
        super::native_delegation::workspace_report_ready(task) || task.cleanup_done;
    if !report_now_available || task.workspace.is_none() {
        return false;
    }
    let Some(fs) = summary else {
        return true;
    };
    fs.pointer("/git/report_status").and_then(Value::as_str) == Some("unavailable")
        || (task.cleanup_done && fs.get("stop_confirmed").and_then(Value::as_bool) == Some(false))
}

fn sync_steps_from_tasks(
    st: &DaemonState,
    graph: &mut NativeGraphRecord,
    now: i64,
) -> (bool, Vec<String>) {
    let mut changed = false;
    let mut to_cancel = Vec::new();
    for idx in 0..graph.steps.len() {
        if graph.steps[idx].state != "running" {
            // Rattrapage du rapport Git/cleanup si le worker distant a remis son
            // rapport d'espace de travail juste après le passage en état terminal.
            let prod_tid = graph.steps[idx]
                .convergence_state
                .as_ref()
                .and_then(|cs| cs.producer_task_id.as_deref())
                .or(graph.steps[idx].task_id.as_deref());
            if matches!(graph.steps[idx].state.as_str(), "failed" | "cancelled")
                && let Some(tid) = prod_tid
                && let Ok(Some(ptask)) = st.delegation_store.get(tid)
                && factual_summary_needs_workspace_refresh(
                    graph.steps[idx].factual_summary.as_ref(),
                    &ptask,
                )
            {
                graph.steps[idx].factual_summary = Some(super::native_delegation::factual_summary(
                    &ptask,
                    ptask.result.as_ref().map(String::len),
                ));
                changed = true;
            }
            continue;
        }
        if graph.steps[idx].map_state.is_some() {
            let (c, cancels) = sync_map_step_from_tasks(st, graph, idx, now);
            to_cancel.extend(cancels);
            if c {
                changed = true;
            }
            continue;
        }
        match try_requeue_free_step_before_work(st, graph, idx, now) {
            BeforeWork::Unchanged => {}
            BeforeWork::AwaitStop => continue,
            BeforeWork::Requeued { cancel } => {
                to_cancel.extend(cancel);
                changed = true;
                continue;
            }
        }
        if graph.steps[idx].convergence.is_some() {
            let prev_state = graph.steps[idx].state.clone();
            let is_best_of_n = graph.steps[idx]
                .convergence_state
                .as_ref()
                .is_some_and(|cs| cs.phase == "escalating_candidates");
            let step_changed = if is_best_of_n {
                let (c, cancels) =
                    sync_escalation_candidates_from_tasks(st, &mut graph.steps[idx], now);
                to_cancel.extend(cancels);
                c
            } else {
                let (c, cancels) = sync_convergence_step_from_tasks(st, &mut graph.steps[idx], now);
                to_cancel.extend(cancels);
                c
            };
            if step_changed {
                changed = true;
                if prev_state != "completed"
                    && graph.steps[idx].state == "completed"
                    && let Some(ptid) = graph.steps[idx].task_id.as_deref()
                    && let Ok(Some(ptask)) = st.delegation_store.get(ptid)
                    && let Some(raw_res) = ptask.result.as_deref()
                {
                    apply_blackboard_updates(graph, idx, raw_res, now);
                }
            }
            continue;
        }
        let Some(task_id) = graph.steps[idx].task_id.clone() else {
            continue;
        };
        let Ok(Some(task)) = st.delegation_store.get(&task_id) else {
            continue;
        };
        match task.state.as_str() {
            "result_available" if super::native_delegation::workspace_report_ready(&task) => {
                graph.steps[idx].state = "completed".into();
                graph.steps[idx].finished_at = Some(now);
                graph.steps[idx].error = None;
                graph.steps[idx].result_excerpt = task
                    .result
                    .as_deref()
                    .map(|r| r.chars().take(MAX_DEP_EXCERPT_CHARS).collect());
                graph.steps[idx].factual_summary = Some(super::native_delegation::factual_summary(
                    &task,
                    task.result.as_ref().map(String::len),
                ));
                if let Some(raw_res) = task.result.as_deref() {
                    apply_blackboard_updates(graph, idx, raw_res, now);
                }
                changed = true;
            }
            "failed" if terminal_workspace_report_ready_or_expired(&task, now) => {
                if try_schedule_flex_step_quota_failover(&mut graph.steps[idx], &task) {
                    changed = true;
                } else {
                    graph.steps[idx].state = "failed".into();
                    graph.steps[idx].finished_at = Some(now);
                    graph.steps[idx].error =
                        Some(enrich_step_terminal_error(&task, || "task_failed".into()));
                    graph.steps[idx].factual_summary =
                        Some(super::native_delegation::factual_summary(&task, None));
                    changed = true;
                }
            }
            "cancelled" if terminal_workspace_report_ready_or_expired(&task, now) => {
                graph.steps[idx].state = "cancelled".into();
                graph.steps[idx].finished_at = Some(now);
                graph.steps[idx].error = Some(cancelled_task_error(
                    &st.delegation_store,
                    &task_id,
                    "task_cancelled",
                ));
                graph.steps[idx].factual_summary =
                    Some(super::native_delegation::factual_summary(&task, None));
                changed = true;
            }
            "queued"
                if super::native_delegation::task_admission_interrupted_before_prepared(
                    st, &task,
                )
                .unwrap_or(false) =>
            {
                graph.steps[idx].state = "failed".into();
                graph.steps[idx].finished_at = Some(now);
                graph.steps[idx].error = Some("coordinator_restarted_before_prepared".into());
                graph.steps[idx].factual_summary =
                    Some(super::native_delegation::factual_summary(&task, None));
                to_cancel.push(task_id);
                changed = true;
            }
            "queued" | "starting" if super::native_delegation::task_remote_start_stalled(&task) => {
                graph.steps[idx].state = "failed".into();
                graph.steps[idx].finished_at = Some(now);
                graph.steps[idx].error = task
                    .error
                    .clone()
                    .or_else(|| Some("remote_start_failed".into()));
                graph.steps[idx].factual_summary =
                    Some(super::native_delegation::factual_summary(&task, None));
                to_cancel.push(task_id);
                changed = true;
            }
            _ => {}
        }
    }
    (changed, to_cancel)
}

/// Détermine si l'échec d'un vérificateur provient d'un refus déterministe du
/// moteur ou du modèle choisi automatiquement (`model_not_accepted`, `command_missing`),
/// qu'il est inutile de retenter à l'identique sur le même moteur.
fn is_deterministic_verifier_engine_failure(err: Option<&str>) -> bool {
    let Some(code) = err else {
        return false;
    };
    code.starts_with("remote_start_failed:model_not_accepted")
        || code.starts_with("remote_start_failed:command_missing")
        || super::native_delegation::workspace_trust_failure(code)
}

fn verifier_choice_is_free(verify: &AutoDelegateV2) -> bool {
    verify.engine.is_none()
        && verify.model.is_none()
        && verify.connection_id.is_none()
        && verify.agent_type.is_none()
        && verify
            .pin
            .as_ref()
            .is_none_or(|pin| pin.engine.is_none() && pin.model.is_none())
}

/// Le refus porte sur un couple moteur/dossier. Aucun ajout de droit et
/// aucune modification du choix explicite de la personne qui a créé le graphe.
fn select_verifier_after_trust_refusal(
    st: &DaemonState,
    verify: &mut AutoDelegateV2,
    excluded: &[&str],
) -> Option<&'static str> {
    use super::native_delegation as routing;
    if !verifier_choice_is_free(verify) {
        return None;
    }
    if let Some(tier) = verify.tier {
        if !routing::resolve_capability_class_excluding_pub(st, verify, tier, excluded) {
            return None;
        }
        verify.tier = None;
    } else {
        let pick = routing::pick_diverse_healthy_engine_pick_for_machine_pub(
            st,
            excluded,
            verify.machine_id.as_deref(),
        )?;
        verify.engine = Some(pick.engine);
        verify.model = pick.model;
    }
    let family =
        routing::effective_engine_family(verify.engine.as_deref(), verify.model.as_deref());
    (!family.is_empty() && !excluded.contains(&family)).then_some(family)
}

/// Détermine si l'échec d'un vérificateur en lecture seule provient d'un incident
/// d'adaptateur ACP (`acp_permission_denied` ou `acp_empty_response`) indépendant
/// du travail du producteur : éligible à une bascule vers un autre vérificateur
/// orthogonal sain (ou à une unique reprise si aucun autre moteur orthogonal
/// n'est disponible), sans jeter le commit validé du producteur.
fn is_recoverable_verifier_adapter_failure(err: Option<&str>) -> bool {
    let Some(code) = err.map(str::trim) else {
        return false;
    };
    code.starts_with("acp_permission_denied")
        || code.starts_with("acp_empty_response")
        || code.starts_with("acp_retriable_error")
        // Programme du fournisseur fermé seul en plein tour (souvent préfixé par
        // « livraison échouée: ») : basculer de vérificateur, garder le producteur.
        || code.contains("acp_provider_exited")
}

/// Détermine si l'échec d'une tâche vérificatrice correspond à un incident transitoire
/// de démarrage/worker avant exécution (reprise sûre sans jeter le commit du producteur).
fn is_transient_verifier_start_failure(err: Option<&str>) -> bool {
    let Some(code) = err else {
        return false;
    };
    if is_deterministic_verifier_engine_failure(Some(code)) {
        return false;
    }
    code == "remote_start_failed"
        || code.starts_with("remote_start_failed:")
        || code == "worker_unavailable"
        || code == "remote_execution_ended"
        || code == "unreachable"
}

/// Détermine si l'échec d'un vérificateur provient d'un quota fournisseur épuisé
/// (`usage_limit` ou `provider_quota_exhausted`), éligible à une bascule automatique
/// vers un autre fournisseur sain sans jeter le commit validé du producteur.
fn is_quota_exhausted_verifier_failure(err: Option<&str>) -> bool {
    let Some(raw) = err.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    if raw == "usage_limit" || raw == "provider_quota_exhausted" {
        return true;
    }
    serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|v| v.get("code").and_then(Value::as_str).map(str::to_string))
        .is_some_and(|code| code == "usage_limit" || code == "provider_quota_exhausted")
}

const MAX_VERIFIER_START_RETRIES: u8 = 2;
/// Attentes d'une place libre pour le vérificateur : environ 4 h au total, dans la
/// limite du budget de durée du graphe.
const MAX_VERIFIER_CAPACITY_WAITS: u16 = 48;

/// Prévient l'agent propriétaire du graphe qu'une étape attend une place libre
/// (plafond de missions atteint), une seule fois par étape et par rôle.
fn notify_capacity_wait(
    st: &DaemonState,
    owner: &str,
    graph_id: &str,
    step_id: &str,
    what: &str,
    now: i64,
) {
    let (per_agent, fleet) = crate::instance_settings::mission_caps();
    let body = format!(
        "Bridget : plafond de missions atteint ({per_agent} missions actives par agent, ou {fleet} sur la flotte). La {what} « {step_id} » du graphe {graph_id} attend qu'une place se libère ; nouvel essai dans 30 s, puis jusqu'à 5 min d'intervalle, pendant 4 h au plus. Rien à faire : le travail déjà produit est conservé. Pour aller plus vite, terminez ou annulez une mission devenue inutile. Ce plafond se règle dans la console Bridget, onglet Quotas & cache."
    );
    let id = format!("capacity-wait:{graph_id}:{step_id}:{what}");
    if let Err(error) =
        crate::information_notices::post(st.store.connection(), owner, &id, &body, now)
    {
        warn!("avis de plafond non déposé : {error}");
    }
}

/// Attentes du retour d'un worker déconnecté avant d'échouer l'étape : environ
/// 30 min (30 s, 60 s, 120 s puis 5 min).
const MAX_WORKER_RETURN_WAITS: u16 = 8;

/// Le délai progresse par motif, la clé progresse toutes causes confondues.
fn start_wait_attempt(code: &str, worker: bool, total: u16, disconnected: u16) -> Option<u16> {
    let capacity = total.checked_sub(disconnected)?;
    if total >= MAX_VERIFIER_CAPACITY_WAITS + MAX_WORKER_RETURN_WAITS {
        return None;
    }
    if worker {
        (disconnected < MAX_WORKER_RETURN_WAITS).then_some(disconnected)
    } else {
        (is_capacity_refusal(code) && capacity < MAX_VERIFIER_CAPACITY_WAITS).then_some(capacity)
    }
}

/// Refus d'admission dû seulement à des workers déconnectés : toutes les raisons
/// connues sont `worker_unavailable`. Une autre raison (compte, projet, capacité)
/// garde l'échec immédiat, car attendre ne la résoudrait pas.
fn is_transient_worker_refusal(result: &Value) -> bool {
    let code = result["code"]
        .as_str()
        .or_else(|| result["error"].as_str())
        .unwrap_or("");
    // Le graphe a déjà annulé la tâche restée en file : rien n'a été lancé.
    if code == "worker_unavailable"
        || (code != "remote_start_failed" && is_interrupted_start_failure(Some(code)))
    {
        return true;
    }
    if code != "routing_candidate_unavailable" {
        return false;
    }
    let detail = &result["detail"];
    let only_worker = |items: &Value| {
        items.as_array().is_some_and(|list| {
            !list.is_empty() && list.iter().all(|r| r["code"] == "worker_unavailable")
        })
    };
    let reasons = &detail["reasons"];
    let targets = &detail["probe_targets"];
    (reasons.is_null() || only_worker(reasons))
        && (targets.is_null() || only_worker(targets))
        && !(reasons.is_null() && targets.is_null())
}

fn worker_refusal_machines(result: &Value) -> String {
    let mut machines: Vec<&str> = result["detail"]["probe_targets"]
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|t| t["machine_id"].as_str())
                .collect()
        })
        .unwrap_or_default();
    machines.sort_unstable();
    machines.dedup();
    if machines.is_empty() {
        "la machine demandée".into()
    } else {
        machines.join(", ")
    }
}

/// Prévient une fois l'agent propriétaire qu'une étape attend le retour d'un worker.
fn notify_worker_wait(
    st: &DaemonState,
    owner: &str,
    graph_id: &str,
    step_id: &str,
    machines: &str,
    now: i64,
) {
    let body = format!(
        "Bridget : le worker de {machines} est momentanément déconnecté. L'étape « {step_id} » du graphe {graph_id} attend son retour au lieu d'échouer ; nouvel essai dans 30 s, puis jusqu'à 5 min d'intervalle, pendant 30 min au plus. Rien à faire : aucune mission n'a démarré et le graphe relance seul sous une nouvelle clé. Si l'attente dure, vérifiez que la machine est allumée et joignable."
    );
    let id = format!("worker-wait:{graph_id}:{step_id}");
    if let Err(error) =
        crate::information_notices::post(st.store.connection(), owner, &id, &body, now)
    {
        warn!("avis d'attente de worker non déposé : {error}");
    }
}

/// Clé de requête d'une nouvelle tentative après une attente de place : retire le
/// suffixe de l'attente précédente, ajoute `-w<n>`, reste dans 128 octets.
fn capacity_wait_request_id(current: &str, previous_waits: u16, waits: u16) -> String {
    let previous = format!("-w{previous_waits}");
    let base = if previous_waits > 0 && current.ends_with(&previous) {
        &current[..current.len() - previous.len()]
    } else {
        current
    };
    let suffix = format!("-w{waits}");
    let mut base: String = base.to_string();
    while base.len() + suffix.len() > 128 {
        base.pop();
    }
    format!("{base}{suffix}")
}

/// Délai avant de retenter le vérificateur après un plafond de missions actives.
fn verifier_capacity_wait_secs(waits: u16) -> i64 {
    match waits {
        0 => 30,
        1 => 60,
        2 => 120,
        _ => 300,
    }
}
const MAX_VERIFIER_QUOTA_FAILOVERS: u8 = 4;

/// Synchronise une étape de convergence bornée (`producing` / `verifying`) depuis
/// les tâches durables stockées dans `DelegationStore`, sans appel bloquant sous verrou.
pub(crate) fn sync_convergence_step_from_tasks(
    st: &DaemonState,
    step: &mut NativeGraphStepRecord,
    now: i64,
) -> (bool, Vec<String>) {
    let Some(cs) = step.convergence_state.as_mut() else {
        return (false, Vec::new());
    };
    match cs.phase.as_str() {
        "producing" => {
            let Some(task_id) = cs.producer_task_id.as_deref().or(step.task_id.as_deref()) else {
                return (false, Vec::new());
            };
            let Ok(Some(task)) = st.delegation_store.get(task_id) else {
                return (false, Vec::new());
            };
            match task.state.as_str() {
                "result_available"
                    if task.round >= cs.producer_expected_round
                        && super::native_delegation::workspace_report_ready(&task) =>
                {
                    let fs = super::native_delegation::factual_summary(
                        &task,
                        task.result.as_ref().map(String::len),
                    );
                    let producer_commit = task
                        .workspace
                        .as_ref()
                        .and_then(|ws| ws.head_commit.as_deref())
                        .filter(|sha| is_valid_git_sha40(sha))
                        .or_else(|| extract_commit_from_factual_summary(&fs))
                        .map(str::to_owned);
                    // Travail produit inconnu (rapport du dossier de travail indisponible) :
                    // ne pas faire relire la base à la place du livrable.
                    if producer_commit.is_none()
                        && let Some(ws) = task.workspace.as_ref()
                        && matches!(ws.strategy, crate::delegation::WorkspaceStrategy::Worktree)
                        && ws.commit_count.is_none()
                    {
                        if let Some(iter_rec) = cs.iterations.last_mut() {
                            iter_rec.finished_at = Some(now);
                        }
                        cs.phase = "done".into();
                        cs.outcome = Some("failed".into());
                        step.state = "failed".into();
                        step.error = Some(format!(
                            "producer_workspace_unknown: Bridget n'a pas pu lire le dossier de travail du producteur (tâche {task_id}) : son commit produit est inconnu, la vérification n'a donc pas été lancée sur une autre révision. Le travail est conservé dans {} (branche {}). Relisez la tête de cette branche puis faites vérifier ce commit exact (expected_base_commit), sous une nouvelle clé.",
                            ws.path, ws.branch
                        ));
                        step.finished_at = Some(now);
                        return (true, Vec::new());
                    }
                    let excerpt = task
                        .result
                        .as_deref()
                        .map(|r| r.chars().take(MAX_DEP_EXCERPT_CHARS).collect());
                    let needs_guards =
                        prepare_pre_verify_guards_for_step(step, &task, producer_commit.as_deref())
                            .is_some();
                    apply_producer_iteration_result(
                        step,
                        task.round,
                        producer_commit,
                        excerpt,
                        fs,
                        now,
                    );
                    if needs_guards
                        && let Some(cs_after) = step.convergence_state.as_mut()
                        && matches!(cs_after.phase.as_str(), "pending_gate" | "pending_verify")
                    {
                        cs_after.phase = "pending_guards".into();
                    }
                    (true, Vec::new())
                }
                "failed" | "cancelled"
                    if terminal_workspace_report_ready_or_expired(&task, now) =>
                {
                    if let Some(iter_rec) = cs.iterations.last_mut() {
                        iter_rec.finished_at = Some(now);
                    }
                    cs.phase = "done".into();
                    cs.outcome = Some(if task.state == "cancelled" {
                        "cancelled".into()
                    } else {
                        "failed".into()
                    });
                    step.state = task.state.clone();
                    step.finished_at = Some(now);
                    step.error = Some(if task.state == "cancelled" {
                        task.error.clone().unwrap_or_else(|| {
                            cancelled_task_error(&st.delegation_store, task_id, "task_cancelled")
                        })
                    } else {
                        enrich_step_terminal_error(&task, || "producer_task_failed".into())
                    });
                    step.factual_summary =
                        Some(super::native_delegation::factual_summary(&task, None));
                    (true, Vec::new())
                }
                "queued"
                    if super::native_delegation::task_admission_interrupted_before_prepared(
                        st, &task,
                    )
                    .unwrap_or(false) =>
                {
                    if let Some(iter_rec) = cs.iterations.last_mut() {
                        iter_rec.finished_at = Some(now);
                    }
                    cs.phase = "done".into();
                    cs.outcome = Some("failed".into());
                    step.state = "failed".into();
                    step.finished_at = Some(now);
                    step.error = Some("coordinator_restarted_before_prepared".into());
                    step.factual_summary =
                        Some(super::native_delegation::factual_summary(&task, None));
                    (true, vec![task_id.to_string()])
                }
                "queued" | "starting"
                    if super::native_delegation::task_remote_start_stalled(&task) =>
                {
                    if let Some(iter_rec) = cs.iterations.last_mut() {
                        iter_rec.finished_at = Some(now);
                    }
                    cs.phase = "done".into();
                    cs.outcome = Some("failed".into());
                    step.state = "failed".into();
                    step.finished_at = Some(now);
                    step.error = task
                        .error
                        .clone()
                        .or_else(|| Some("remote_start_failed".into()));
                    step.factual_summary =
                        Some(super::native_delegation::factual_summary(&task, None));
                    (true, vec![task_id.to_string()])
                }
                _ => (false, Vec::new()),
            }
        }
        "verifying" => {
            let Some(task_id) = cs.verifier_task_id.as_deref().or(step.task_id.as_deref()) else {
                return (false, Vec::new());
            };
            let Ok(Some(task)) = st.delegation_store.get(task_id) else {
                return (false, Vec::new());
            };
            if cs.pre_verify_active {
                match task.state.as_str() {
                    "result_available" => {
                        let parsed =
                            parse_convergence_verdict(task.result.as_deref().unwrap_or(""));
                        cs.pre_verify_active = false;
                        cs.pre_verify_completed_iteration = cs.current_iteration;
                        if matches!(parsed, ParsedVerdict::Revise { .. }) {
                            apply_verifier_verdict(step, parsed, now);
                        } else {
                            // `approve` ou verdict illisible/escalade du pré-vérificateur rapide Classe B :
                            // passage fail-open immédiat au vérificateur principal.
                            cs.verifier_task_id = None;
                            cs.verifier_start_retries = 0;
                            cs.verifier_retry_after = None;
                            cs.phase = "pending_verify".into();
                        }
                        return (true, Vec::new());
                    }
                    "failed" | "cancelled" => {
                        // Fail-open : un échec technique/quota du pré-vérificateur Classe B ne jette
                        // jamais le commit du producteur et passe la main au vérificateur principal.
                        if task
                            .error
                            .as_deref()
                            .is_some_and(super::native_delegation::workspace_trust_failure)
                            && step
                                .convergence
                                .as_ref()
                                .is_some_and(|c| verifier_choice_is_free(&c.verify))
                        {
                            let family = infer_engine_from_task(&task);
                            if family != "auto" && !cs.verifier_exhausted_families.contains(&family)
                            {
                                cs.verifier_exhausted_families.push(family);
                            }
                        }
                        cs.pre_verify_active = false;
                        cs.pre_verify_completed_iteration = cs.current_iteration;
                        cs.verifier_task_id = None;
                        cs.verifier_start_retries = 0;
                        cs.verifier_retry_after = None;
                        cs.phase = "pending_verify".into();
                        return (true, Vec::new());
                    }
                    _ => return (false, Vec::new()),
                }
            }
            match task.state.as_str() {
                "result_available" => {
                    let parsed = parse_convergence_verdict(task.result.as_deref().unwrap_or(""));
                    // Un vérificateur qui finit son tour sans ligne de verdict n'a jugé
                    // ni le producteur ni la porte : relancer la vérification (bornée),
                    // sur une autre famille de modèles si le choix est libre et possible.
                    if matches!(parsed, ParsedVerdict::Unparseable)
                        && cs.verifier_start_retries < MAX_VERIFIER_START_RETRIES
                    {
                        let fam = super::native_delegation::effective_engine_family(
                            Some(&task.definition.command),
                            task_effective_model(&task),
                        );
                        let free = step
                            .convergence
                            .as_ref()
                            .is_some_and(|c| c.verify.engine.is_none() && c.verify.model.is_none());
                        if free
                            && !fam.is_empty()
                            && !cs.verifier_exhausted_families.iter().any(|f| f == fam)
                        {
                            let mut excluded: Vec<&str> = cs
                                .verifier_exhausted_families
                                .iter()
                                .map(String::as_str)
                                .collect();
                            excluded.push(fam);
                            let target = step
                                .convergence
                                .as_ref()
                                .and_then(|c| c.verify.machine_id.as_deref());
                            if super::native_delegation::pick_diverse_healthy_engine_pick_for_machine_pub(
                                st, &excluded, target,
                            )
                            .is_some()
                            {
                                cs.verifier_exhausted_families.push(fam.to_string());
                            }
                        }
                        if let Some(iter_rec) = cs.iterations.last_mut() {
                            iter_rec.verdict = Some("unparseable_retried".into());
                        }
                        cs.verifier_start_retries = cs.verifier_start_retries.saturating_add(1);
                        cs.verifier_retry_after = Some(now.saturating_add(2));
                        cs.verifier_task_id = None;
                        cs.phase = "pending_verify".into();
                        return (true, Vec::new());
                    }
                    apply_verifier_verdict(step, parsed, now);
                    (true, Vec::new())
                }
                "failed"
                    if is_transient_verifier_start_failure(task.error.as_deref())
                        && cs.verifier_start_retries < MAX_VERIFIER_START_RETRIES =>
                {
                    cs.verifier_start_retries = cs.verifier_start_retries.saturating_add(1);
                    cs.verifier_retry_after =
                        Some(now.saturating_add(10 * i64::from(cs.verifier_start_retries)));
                    cs.verifier_task_id = None;
                    cs.phase = "pending_verify".into();
                    (true, Vec::new())
                }
                "failed"
                    if (is_quota_exhausted_verifier_failure(task.error.as_deref())
                        || ((is_deterministic_verifier_engine_failure(task.error.as_deref())
                            || is_recoverable_verifier_adapter_failure(
                                task.error.as_deref(),
                            ))
                            && step
                                .convergence
                                .as_ref()
                                .is_some_and(|c| verifier_choice_is_free(&c.verify))))
                        && cs.verifier_start_retries < MAX_VERIFIER_QUOTA_FAILOVERS =>
                {
                    let failed_fam = {
                        let from_task = super::native_delegation::effective_engine_family(
                            Some(&task.definition.command),
                            task_effective_model(&task),
                        );
                        if !from_task.is_empty() {
                            from_task
                        } else {
                            let iter_rec = cs.iterations.last();
                            super::native_delegation::effective_engine_family(
                                iter_rec.and_then(|r| r.verifier_engine.as_deref()),
                                iter_rec.and_then(|r| r.verifier_model.as_deref()),
                            )
                        }
                    };
                    let different_provider = step
                        .convergence
                        .as_ref()
                        .is_some_and(|c| c.different_provider);
                    let target_machine = step
                        .convergence
                        .as_ref()
                        .and_then(|c| c.verify.machine_id.as_deref());
                    let prod_fam = if different_provider {
                        let pt = cs
                            .producer_task_id
                            .as_deref()
                            .and_then(|ptid| st.delegation_store.get(ptid).ok().flatten());

                        pt.as_ref()
                            .map(|t| {
                                super::native_delegation::effective_engine_family(
                                    Some(&t.definition.command),
                                    task_effective_model(t),
                                )
                            })
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| {
                                super::native_delegation::effective_engine_family(
                                    step.delegation.engine.as_deref(),
                                    step.delegation.model.as_deref(),
                                )
                            })
                    } else {
                        ""
                    };
                    let mut next_excluded: Vec<&str> = cs
                        .verifier_exhausted_families
                        .iter()
                        .map(String::as_str)
                        .collect();
                    if !failed_fam.is_empty() && !next_excluded.contains(&failed_fam) {
                        next_excluded.push(failed_fam);
                    }
                    if !prod_fam.is_empty() && !next_excluded.contains(&prod_fam) {
                        next_excluded.push(prod_fam);
                    }
                    let can_exclude = !failed_fam.is_empty()
                        || !task
                            .error
                            .as_deref()
                            .is_some_and(super::native_delegation::workspace_trust_failure);
                    let has_fallback = can_exclude &&
                        super::native_delegation::pick_diverse_healthy_engine_pick_for_machine_pub(
                            st,
                            &next_excluded,
                            target_machine,
                        )
                        .is_some();
                    if has_fallback {
                        if !failed_fam.is_empty()
                            && !cs
                                .verifier_exhausted_families
                                .iter()
                                .any(|f| f == failed_fam)
                        {
                            cs.verifier_exhausted_families.push(failed_fam.to_string());
                        }
                        cs.verifier_start_retries = cs.verifier_start_retries.saturating_add(1);
                        cs.verifier_retry_after = Some(now.saturating_add(2));
                        cs.verifier_task_id = None;
                        cs.phase = "pending_verify".into();
                        (true, Vec::new())
                    } else if is_recoverable_verifier_adapter_failure(task.error.as_deref())
                        && cs.verifier_start_retries == 0
                    {
                        // Aucun autre moteur orthogonal disponible : une unique reprise sur le
                        // meme verificateur en lecture seule sans jeter le commit du producteur.
                        cs.verifier_start_retries = 1;
                        cs.verifier_retry_after = Some(now.saturating_add(2));
                        cs.verifier_task_id = None;
                        cs.phase = "pending_verify".into();
                        (true, Vec::new())
                    } else {
                        if let Some(iter_rec) = cs.iterations.last_mut() {
                            iter_rec.finished_at = Some(now);
                        }
                        cs.phase = "done".into();
                        cs.outcome = Some("failed".into());
                        step.state = "failed".into();
                        step.finished_at = Some(now);
                        step.error = task.error.clone().or_else(|| Some("usage_limit".into()));
                        (true, Vec::new())
                    }
                }
                "failed"
                    if is_recoverable_verifier_adapter_failure(task.error.as_deref())
                        && cs.verifier_start_retries == 0 =>
                {
                    // Verificateur fige par l'appelant ayant subi un incident ACP en lecture
                    // seule : une unique reprise sans jeter le commit du producteur.
                    cs.verifier_start_retries = 1;
                    cs.verifier_retry_after = Some(now.saturating_add(2));
                    cs.verifier_task_id = None;
                    cs.phase = "pending_verify".into();
                    (true, Vec::new())
                }
                "queued"
                    if super::native_delegation::task_admission_interrupted_before_prepared(
                        st, &task,
                    )
                    .unwrap_or(false) =>
                {
                    let cancel_tid = task_id.to_string();
                    if cs.verifier_start_retries < MAX_VERIFIER_START_RETRIES {
                        cs.verifier_start_retries = cs.verifier_start_retries.saturating_add(1);
                        cs.verifier_retry_after =
                            Some(now.saturating_add(10 * i64::from(cs.verifier_start_retries)));
                        cs.verifier_task_id = None;
                        cs.phase = "pending_verify".into();
                    } else {
                        if let Some(iter_rec) = cs.iterations.last_mut() {
                            iter_rec.finished_at = Some(now);
                        }
                        cs.phase = "done".into();
                        cs.outcome = Some("failed".into());
                        step.state = "failed".into();
                        step.finished_at = Some(now);
                        step.error = Some("coordinator_restarted_before_prepared".into());
                    }
                    (true, vec![cancel_tid])
                }
                "queued" | "starting"
                    if super::native_delegation::task_remote_start_stalled(&task) =>
                {
                    let cancel_tid = task_id.to_string();
                    if is_transient_verifier_start_failure(task.error.as_deref())
                        && cs.verifier_start_retries < MAX_VERIFIER_START_RETRIES
                    {
                        cs.verifier_start_retries = cs.verifier_start_retries.saturating_add(1);
                        cs.verifier_retry_after =
                            Some(now.saturating_add(10 * i64::from(cs.verifier_start_retries)));
                        cs.verifier_task_id = None;
                        cs.phase = "pending_verify".into();
                    } else {
                        if let Some(iter_rec) = cs.iterations.last_mut() {
                            iter_rec.finished_at = Some(now);
                        }
                        cs.phase = "done".into();
                        cs.outcome = Some("failed".into());
                        step.state = "failed".into();
                        step.finished_at = Some(now);
                        step.error = task
                            .error
                            .clone()
                            .or_else(|| Some("remote_start_failed".into()));
                    }
                    (true, vec![cancel_tid])
                }
                "failed" | "cancelled" => {
                    if let Some(iter_rec) = cs.iterations.last_mut() {
                        iter_rec.finished_at = Some(now);
                    }
                    cs.phase = "done".into();
                    cs.outcome = Some(if task.state == "cancelled" {
                        "cancelled".into()
                    } else {
                        "failed".into()
                    });
                    step.state = task.state.clone();
                    step.finished_at = Some(now);
                    step.error = task.error.clone().or_else(|| {
                        Some(if task.state == "cancelled" {
                            cancelled_task_error(
                                &st.delegation_store,
                                task_id,
                                "verifier_task_cancelled",
                            )
                        } else {
                            "verifier_task_failed".into()
                        })
                    });
                    (true, Vec::new())
                }
                _ => (false, Vec::new()),
            }
        }
        _ => (false, Vec::new()),
    }
}

/// Tente une escalade unique et bornée vers le palier 1 (modèle/moteur/effort/machine plus fort)
/// sur `stagnated` ou `max_iterations_reached`. Ne se déclenche JAMAIS sur `verdict == "escalate"`.
/// Si l'escalade n'est pas configurée ou déjà consommée (`tier_escalated == true`), termine
/// l'étape en échec avec `trigger` comme `outcome` et renvoie `false`.
fn try_trigger_escalation(
    step: &mut NativeGraphStepRecord,
    trigger: &str,
    reason: String,
    now: i64,
) -> bool {
    let escalation_cfg = step.convergence.as_ref().and_then(|c| c.escalation.clone());
    let Some(cs) = step.convergence_state.as_mut() else {
        return false;
    };
    let eligible = escalation_cfg.as_ref().is_some_and(|esc| {
        !cs.tier_escalated
            && cs.escalation_tier == 0
            && ((trigger == "stagnated" && esc.on_stagnation)
                || (trigger == "max_iterations_reached" && esc.on_max_iterations))
    });
    if eligible && let Some(esc) = escalation_cfg {
        if let Some(old_ptid) = cs.producer_task_id.take()
            && !cs.prior_producer_task_ids.contains(&old_ptid)
        {
            cs.prior_producer_task_ids.push(old_ptid);
        }
        cs.verifier_task_id = None;
        cs.verifier_start_retries = 0;
        cs.verifier_retry_after = None;
        cs.gate_transient_retries = 0;
        cs.gate_retry_after = None;
        cs.escalation_tier = 1;
        cs.tier_escalated = true;
        cs.escalated_from_reason = Some(trigger.to_string());
        cs.max_iterations = cs
            .max_iterations
            .saturating_add(esc.extra_iterations)
            .min(MAX_TOTAL_CONVERGENCE_ITERATIONS);
        cs.total_max_iterations = cs.max_iterations;
        cs.seen_commits.clear();
        cs.seen_blocking_fingerprints.clear();
        cs.last_blocking_fingerprint = None;
        cs.current_iteration = cs.current_iteration.saturating_add(1);
        if esc.candidates > 1 {
            cs.winning_candidate_id = None;
            cs.escalation_candidates = (0..esc.candidates)
                .map(|cid| NativeGraphEscalationCandidate {
                    candidate_id: cid,
                    phase: "pending_produce".into(),
                    engine: None,
                    model: None,
                    producer_task_id: None,
                    producer_commit: None,
                    verifier_task_id: None,
                    gate_passed: None,
                    verdict: None,
                    reason: None,
                    result_excerpt: None,
                    factual_summary: None,
                })
                .collect();
            cs.phase = "escalating_candidates".into();
        } else {
            cs.phase = "pending_produce".into();
        }
        if let Some(iter_rec) = cs.iterations.last_mut() {
            if iter_rec.reason.is_none() {
                iter_rec.reason = Some(reason);
            }
            iter_rec.finished_at.get_or_insert(now);
        }
        return true;
    }

    if trigger == "stagnated" {
        cs.stagnation_saved_iterations =
            u32::from(cs.max_iterations.saturating_sub(cs.current_iteration));
    }
    if let Some(iter_rec) = cs.iterations.last_mut() {
        iter_rec.finished_at.get_or_insert(now);
    }
    cs.phase = "done".into();
    cs.outcome = Some(trigger.into());
    step.state = "failed".into();
    step.finished_at = Some(now);
    step.error = Some(reason);
    false
}

/// Applique la remise d'une itération producteur sur une étape de convergence,
/// détecte la stagnation / oscillation (`A -> B -> A`) sur l'ensemble des commits vus
/// dans le palier courant, puis bascule vers `pending_gate` (si porte déterministe)
/// ou `pending_verify`.
pub(crate) fn apply_producer_iteration_result(
    step: &mut NativeGraphStepRecord,
    task_round: u32,
    producer_commit: Option<String>,
    excerpt: Option<String>,
    fs: Value,
    now: i64,
) {
    let has_gate = step.convergence.as_ref().is_some_and(|c| c.gate.is_some());
    let Some(cs) = step.convergence_state.as_mut() else {
        return;
    };
    if let Some(iter_rec) = cs.iterations.last_mut() {
        iter_rec.producer_round = task_round;
        iter_rec.producer_commit = producer_commit.clone();
    }
    step.result_excerpt = excerpt;
    step.factual_summary = Some(fs);

    // Détection de stagnation / oscillation #1 : commit déjà vu dans le palier courant
    // (couvre à la fois deux tours consécutifs identiques ET une oscillation A -> B -> A).
    // Le repli `last_producer_commit` n'est utilisé que pour les anciens enregistrements Spec 313
    // désérialisés avec `seen_commits` vide au palier 0.
    let repeated_commit = producer_commit.as_deref().is_some_and(|commit| {
        cs.seen_commits.iter().any(|c| c == commit)
            || (!cs.tier_escalated
                && cs.seen_commits.is_empty()
                && cs.current_iteration >= 2
                && cs.last_producer_commit.as_deref() == Some(commit))
    });
    let prev_failed_at_gate = has_gate
        && cs
            .iterations
            .iter()
            .rev()
            .nth(1)
            .is_some_and(|prev| prev.verdict.as_deref() == Some("gate_failed"));
    if cs.stop_on_stagnation
        && repeated_commit
        && !prev_failed_at_gate
        && let Some(commit) = producer_commit.as_deref()
    {
        let err = format!(
            "convergence_stagnated: commit identique ou oscillant détecté à l'itération {} ({commit})",
            cs.current_iteration
        );
        try_trigger_escalation(step, "stagnated", err, now);
        return;
    }

    let current_commit = producer_commit.clone();
    if let Some(commit) = producer_commit {
        if !cs.seen_commits.iter().any(|c| c == &commit) {
            cs.seen_commits.push(commit.clone());
        }
        cs.last_producer_commit = Some(commit);
    }

    if has_gate {
        if current_commit.is_none() {
            let report_unavailable = step
                .factual_summary
                .as_ref()
                .and_then(|fs| fs.pointer("/git/report_status"))
                .and_then(Value::as_str)
                == Some("unavailable");
            if let Some(iter_rec) = cs.iterations.last_mut() {
                iter_rec.finished_at = Some(now);
            }
            cs.phase = "done".into();
            cs.outcome = Some("gate_unavailable".into());
            step.state = "failed".into();
            step.finished_at = Some(now);
            step.error = Some(if report_unavailable {
                format!(
                    "convergence_gate_unavailable: rapport Git indisponible à l'itération {} (head_commit absent) ; refus d'exécuter la porte déterministe sur un ancien commit.",
                    cs.current_iteration
                )
            } else {
                "convergence_gate_unavailable: le producteur n'a pas fourni de commit Git attesté pour exécuter la porte déterministe."
                    .into()
            });
            return;
        }
        cs.verifier_start_retries = 0;
        cs.verifier_retry_after = None;
        cs.gate_transient_retries = 0;
        cs.gate_retry_after = None;
        cs.phase = "pending_gate".into();
    } else {
        cs.verifier_start_retries = 0;
        cs.verifier_retry_after = None;
        cs.gate_transient_retries = 0;
        cs.gate_retry_after = None;
        cs.phase = "pending_verify".into();
    }
}

const MAX_GATE_TRANSIENT_RETRIES: u8 = 2;

/// Indique si une indisponibilité de porte déterministe provient d'une coupure
/// transitoire du worker (redémarrage/reconnexion) et mérite une relance bornée.
fn is_transient_gate_unavailable(reason: &str) -> bool {
    let lower = reason.to_ascii_lowercase();
    lower.starts_with("gate_worker_unavailable")
        && (lower.contains("workerunavailable")
            || lower.contains("staleconnection")
            || lower.contains("probeexpired"))
}

/// Applique le résultat d'une porte déterministe (0 jeton LLM) sur une étape de convergence.
/// - `unavailable_reason.is_some()` : relance bornée si indisponibilité transitoire du worker,
///   sinon échec fail-closed (`outcome = "gate_unavailable"`).
/// - `passed == true` : porte réussie -> passe à `pending_verify`.
/// - sinon : court-circuite le vérificateur LLM (`gate_saved_verifier_calls += 1`),
///   vérifie stagnation/oscillation + plafond + escalade éventuelle, sinon renvoie au producteur.
pub(crate) fn apply_gate_result(
    step: &mut NativeGraphStepRecord,
    outcome: crate::deterministic_gate::GateExecOutput,
    now: i64,
) {
    let Some(cs) = step.convergence_state.as_mut() else {
        return;
    };
    let mut dirty_worktree_reason: Option<String> = None;
    if let Some(err) = outcome.unavailable_reason {
        if err.starts_with("gate_worktree_dirty") {
            cs.gate_runs = cs.gate_runs.saturating_add(1);
            dirty_worktree_reason = Some(err);
        } else if is_transient_gate_unavailable(&err)
            && cs.gate_transient_retries < MAX_GATE_TRANSIENT_RETRIES
        {
            cs.gate_transient_retries = cs.gate_transient_retries.saturating_add(1);
            cs.gate_retry_after =
                Some(now.saturating_add(15 * i64::from(cs.gate_transient_retries)));
            cs.phase = "pending_gate".into();
            return;
        } else {
            cs.gate_runs = cs.gate_runs.saturating_add(1);
            if let Some(iter_rec) = cs.iterations.last_mut() {
                iter_rec.gate_passed = Some(false);
                iter_rec.gate_duration_ms = Some(outcome.duration_ms);
                iter_rec.verdict = Some("gate_unavailable".into());
                iter_rec.reason = Some(err.clone());
                iter_rec.finished_at = Some(now);
            }
            cs.phase = "done".into();
            cs.outcome = Some("gate_unavailable".into());
            step.state = "failed".into();
            step.finished_at = Some(now);
            step.error = Some(format!("convergence_gate_unavailable: {err}"));
            return;
        }
    } else {
        cs.gate_runs = cs.gate_runs.saturating_add(1);
        cs.gate_transient_retries = 0;
        cs.gate_retry_after = None;
    }
    if dirty_worktree_reason.is_none()
        && outcome.passed
        && !outcome.timed_out
        && outcome.exit_code == Some(0)
    {
        if let Some(iter_rec) = cs.iterations.last_mut() {
            iter_rec.gate_passed = Some(true);
            iter_rec.gate_exit_code = Some(0);
            iter_rec.gate_timed_out = false;
            iter_rec.gate_duration_ms = Some(outcome.duration_ms);
            if !outcome.output_excerpt.trim().is_empty() {
                iter_rec.gate_output_excerpt = Some(outcome.output_excerpt);
            }
        }
        cs.phase = "pending_verify".into();
        return;
    }
    // Échec dû à l'environnement (artefact compilé, dépendance ou données absents du
    // dossier de travail) : ce n'est pas une faute du producteur, aucun tour consommé.
    if dirty_worktree_reason.is_none()
        && !outcome.timed_out
        && let Some(missing) = gate_environment_missing(&outcome.output_excerpt)
    {
        if let Some(iter_rec) = cs.iterations.last_mut() {
            iter_rec.gate_passed = Some(false);
            iter_rec.gate_exit_code = outcome.exit_code;
            iter_rec.gate_timed_out = false;
            iter_rec.gate_duration_ms = Some(outcome.duration_ms);
            iter_rec.gate_output_excerpt = Some(outcome.output_excerpt.clone());
            iter_rec.reason = Some(format!(
                "porte non exécutable : environnement incomplet ({missing}) ; relecture sans le résultat des tests. Fournir un script exécutable .bridget/prepare-gate dans le dépôt (ex. création de .venv ou npm ci) pour rétablir la porte."
            ));
        }
        cs.phase = "pending_verify".into();
        return;
    }
    cs.gate_failures = cs.gate_failures.saturating_add(1);
    cs.gate_saved_verifier_calls = cs.gate_saved_verifier_calls.saturating_add(1);
    let (fp, reason, excerpt) = if let Some(dirty_err) = dirty_worktree_reason {
        (
            "gate_worktree_dirty".to_string(),
            format!("worktree non commité avant la porte ({dirty_err})"),
            "Le worktree contient des modifications non commitées : exécutez `git status`, `git add` puis `git commit` dans votre worktree avant de rendre la main pour relancer la porte déterministe.".to_string(),
        )
    } else {
        let fp = crate::deterministic_gate::gate_failure_fingerprint(
            outcome.exit_code,
            outcome.timed_out,
            &outcome.output_excerpt,
        );
        let reason = if outcome.timed_out {
            format!(
                "porte déterministe expirée après {} ms",
                outcome.duration_ms
            )
        } else {
            format!(
                "porte déterministe en échec (code {:?}, {} ms)",
                outcome.exit_code, outcome.duration_ms
            )
        };
        (fp, reason, outcome.output_excerpt.clone())
    };
    if let Some(iter_rec) = cs.iterations.last_mut() {
        iter_rec.gate_passed = Some(false);
        iter_rec.gate_exit_code = outcome.exit_code;
        iter_rec.gate_timed_out = outcome.timed_out;
        iter_rec.gate_duration_ms = Some(outcome.duration_ms);
        iter_rec.gate_output_excerpt = Some(excerpt.clone());
        iter_rec.verdict = Some("gate_failed".into());
        iter_rec.reason = Some(reason.clone());
        iter_rec.blocking_points = if excerpt.trim().is_empty() {
            vec![reason.clone()]
        } else {
            vec![excerpt]
        };
        iter_rec.blocking_fingerprint = Some(fp.clone());
        iter_rec.finished_at = Some(now);
    }

    let repeated_fp = cs.seen_blocking_fingerprints.iter().any(|s| s == &fp)
        || (cs.current_iteration >= 2
            && cs.last_blocking_fingerprint.as_deref() == Some(fp.as_str()));
    if cs.stop_on_stagnation && repeated_fp {
        let err = format!(
            "convergence_stagnated: même échec de porte déterministe répété à l'itération {} ({reason})",
            cs.current_iteration
        );
        try_trigger_escalation(step, "stagnated", err, now);
        return;
    }
    if cs.current_iteration >= cs.max_iterations {
        let err = format!(
            "convergence_max_iterations_reached: {} itérations sans passage de la porte ({reason})",
            cs.max_iterations
        );
        try_trigger_escalation(step, "max_iterations_reached", err, now);
        return;
    }
    if !cs.seen_blocking_fingerprints.iter().any(|s| s == &fp) {
        cs.seen_blocking_fingerprints.push(fp.clone());
    }
    cs.last_blocking_fingerprint = Some(fp);
    cs.current_iteration = cs.current_iteration.saturating_add(1);
    cs.phase = "pending_produce".into();
}

/// Élément d'environnement manquant dans la sortie d'une porte, s'il ne relève pas du code
/// produit : artefact compilé (build/, .node, .wasm), dépendance (node_modules, paquet nommé
/// Node ou Python) ou données hors dépôt. Un fichier source relatif ou sous-module local absent
/// reste une faute du producteur.
fn gate_environment_missing(output: &str) -> Option<String> {
    let markers = [
        "Cannot find module '",
        "Cannot find package '",
        "ENOENT: no such file or directory, open '",
        "ENOENT: no such file or directory, stat '",
        "ModuleNotFoundError: No module named '",
        "ImportError: No module named '",
    ];
    for line in output.lines() {
        for marker in markers {
            let Some(start) = line.find(marker) else {
                continue;
            };
            let rest = &line[start + marker.len()..];
            let name = rest.split('\'').next().unwrap_or("");
            let lower = name.to_ascii_lowercase();
            let artefact = lower.contains("/build/")
                || lower.starts_with("build/")
                || lower.ends_with(".node")
                || lower.ends_with(".wasm")
                || lower.contains("/node_modules/");
            let node_package = marker.starts_with("Cannot find")
                && !name.starts_with('.')
                && !name.starts_with('/')
                && !name.is_empty()
                && (!name.contains('/') || name.starts_with('@'));
            let python_package = marker.ends_with("No module named '")
                && !name.is_empty()
                && !name.contains('.')
                && !name.contains('/')
                && !name.contains('\\')
                && !name.starts_with('_')
                && !matches!(
                    lower.as_str(),
                    "src" | "tests" | "test" | "lib" | "app" | "pkg" | "scripts"
                )
                && name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
            if artefact || node_package || python_package {
                return Some(name.chars().take(160).collect());
            }
        }
    }
    None
}

/// Seuils de la mesure de fiabilité des relecteurs (14 jours glissants).
const VERIFIER_CALIBRATION_WINDOW_SECS: i64 = 14 * 86_400;
const VERIFIER_CALIBRATION_MIN_SAMPLES: usize = 20;
const VERIFIER_CALIBRATION_MIN_FIRST_PASS: f64 = 0.15;

/// Familles de relecteurs à éviter quand Bridget choisit seul : au moins 20 relectures
/// mesurées et moins de 15 % d'approbation au premier passage. Un choix explicite reste libre.
fn calibrated_out_verifier_families(st: &DaemonState) -> Vec<String> {
    let since = unix_timestamp() - VERIFIER_CALIBRATION_WINDOW_SECS;
    let Ok(samples) = st.delegation_store.verifier_first_pass_samples(since) else {
        return Vec::new();
    };
    verifier_families_below_threshold(&samples)
}

fn verifier_families_below_threshold(samples: &[(String, String, bool)]) -> Vec<String> {
    let mut by_family: BTreeMap<String, (usize, usize)> = BTreeMap::new();
    for (engine, model, first_pass) in samples {
        let family = super::native_delegation::effective_engine_family(Some(engine), Some(model));
        if family.is_empty() {
            continue;
        }
        let entry = by_family.entry(family.to_string()).or_default();
        entry.0 += 1;
        entry.1 += usize::from(*first_pass);
    }
    by_family
        .into_iter()
        .filter(|(_, (n, ok))| {
            *n >= VERIFIER_CALIBRATION_MIN_SAMPLES
                && (*ok as f64) < VERIFIER_CALIBRATION_MIN_FIRST_PASS * (*n as f64)
        })
        .map(|(family, _)| family)
        .collect()
}

/// Applique la transition déterministe d'un verdict de vérificateur sur une étape de convergence.
pub(crate) fn apply_verifier_verdict(
    step: &mut NativeGraphStepRecord,
    parsed: ParsedVerdict,
    now: i64,
) {
    let Some(cs) = step.convergence_state.as_mut() else {
        return;
    };
    if let Some(iter_rec) = cs.iterations.last_mut() {
        iter_rec.finished_at = Some(now);
    }
    match parsed {
        ParsedVerdict::Approve { reason } => {
            if let Some(iter_rec) = cs.iterations.last_mut() {
                iter_rec.verdict = Some("approve".into());
                iter_rec.reason = Some(reason);
            }
            cs.phase = "done".into();
            cs.outcome = Some("approved".into());
            step.state = "completed".into();
            step.finished_at = Some(now);
            step.error = None;
            // Exposer la tâche productrice validée comme task_id final pour les étapes aval.
            if let Some(ptid) = cs.producer_task_id.clone() {
                step.task_id = Some(ptid);
            }
        }
        ParsedVerdict::Escalate { reason } => {
            // Un verdict `escalate` court-circuite TOUJOURS l'escalade de modèle intra-étape
            // et remonte immédiatement au parent / humain.
            if let Some(iter_rec) = cs.iterations.last_mut() {
                iter_rec.verdict = Some("escalate".into());
                iter_rec.reason = Some(reason.clone());
            }
            cs.phase = "done".into();
            cs.outcome = Some("escalated".into());
            step.state = "failed".into();
            step.finished_at = Some(now);
            step.error = Some(format!("convergence_escalated: {reason}"));
        }
        ParsedVerdict::Revise {
            reason,
            blocking_points,
            fingerprint,
        } => {
            // Une reformulation ne constitue jamais une approbation.
            if let Some(iter_rec) = cs.iterations.last_mut() {
                iter_rec.verdict = Some("revise".into());
                iter_rec.reason = Some(reason.clone());
                iter_rec.blocking_points = blocking_points;
                iter_rec.blocking_fingerprint = Some(fingerprint.clone());
            }
            // Détection de stagnation / oscillation #2 : empreinte bloquante déjà vue dans le palier.
            let repeated_fp = cs
                .seen_blocking_fingerprints
                .iter()
                .any(|s| s == &fingerprint)
                || (cs.current_iteration >= 2
                    && cs.last_blocking_fingerprint.as_deref() == Some(fingerprint.as_str()));
            if cs.stop_on_stagnation && repeated_fp {
                let err = format!(
                    "convergence_stagnated: motifs bloquants identiques ou oscillants détectés à l'itération {} ({reason})",
                    cs.current_iteration
                );
                try_trigger_escalation(step, "stagnated", err, now);
                return;
            }
            if cs.current_iteration >= cs.max_iterations {
                let err = format!(
                    "convergence_max_iterations_reached: {} itérations sans approbation ({reason})",
                    cs.max_iterations
                );
                try_trigger_escalation(step, "max_iterations_reached", err, now);
                return;
            }
            if !cs
                .seen_blocking_fingerprints
                .iter()
                .any(|s| s == &fingerprint)
            {
                cs.seen_blocking_fingerprints.push(fingerprint.clone());
            }
            cs.last_blocking_fingerprint = Some(fingerprint);
            cs.current_iteration = cs.current_iteration.saturating_add(1);
            cs.phase = "pending_produce".into();
        }
        ParsedVerdict::Unparseable => {
            if let Some(iter_rec) = cs.iterations.last_mut() {
                iter_rec.verdict = Some("unparseable".into());
            }
            cs.phase = "done".into();
            cs.outcome = Some("verdict_unparseable".into());
            step.state = "failed".into();
            step.finished_at = Some(now);
            step.error = Some(
                "convergence_verdict_unparseable: le vérificateur n'a pas rendu de ligne JSON fermée {\"verdict\":\"approve\"|\"revise\"|\"escalate\"}"
                    .into(),
            );
        }
    }
}

struct GraphExecIdentityGuard {
    state: Arc<Mutex<DaemonState>>,
    conn_id: String,
    installed: bool,
}

impl GraphExecIdentityGuard {
    // Un graphe peut survivre au tour interactif qui l’a créé. Pour une nouvelle
    // mission seulement, reprendre la preuve courante si seul le tour a changé.
    // Les continuations et les contrôles avant remise restent stricts.
    fn new_launch_permissions(&self, graph: &NativeGraphRecord) -> Option<ProviderPermissions> {
        let frozen = graph.attested_permissions.as_ref()?;
        if self.installed
            || frozen.source != "native_wrapper"
            || frozen.provider_instance_id != graph.owner_instance
            || frozen.provider_session_id.is_empty()
            || frozen.run_id.is_empty()
        {
            return Some(frozen.clone());
        }
        let st = self.state.lock().recover_poison();
        // Chez un enfant géré, le tour désigne la mission, jamais une relève.
        if !st.managed_by_instance.contains_key(&graph.owner_instance)
            && matches!(st.delegation_store.for_child(&graph.owner), Ok(None))
            && !st.native_permission_refusals.contains_key(&self.conn_id)
            && let Some((live, None)) = st.native_permission_facts.get(&self.conn_id)
            && !live.run_id.is_empty()
            && live.run_id != frozen.run_id
            && let Ok(Some(current)) = super::native_delegation::parent_fact_pub(
                &st,
                &graph.owner,
                &graph.owner_instance,
                None,
                None,
            )
            && &current == live
        {
            let mut expected = frozen.clone();
            expected.run_id.clone_from(&current.run_id);
            if expected == current {
                return Some(current);
            }
        }
        Some(frozen.clone())
    }
}

impl Drop for GraphExecIdentityGuard {
    fn drop(&mut self) {
        if self.installed {
            let mut st = self.state.lock().recover_poison();
            st.graph_exec_identities.remove(&self.conn_id);
        }
    }
}

fn prepare_exec_conn(
    graph: &NativeGraphRecord,
    step_id: &str,
    state: &Arc<Mutex<DaemonState>>,
) -> Result<(String, GraphExecIdentityGuard), String> {
    let mut st = state.lock().recover_poison();
    if st.delegation_store.revoked_agent(&graph.owner)?
        || st.delegation_store.revoked(&graph.owner_instance)?
    {
        return Err("delegation_grant_required".into());
    }
    if let Some(route) = st.router.get_agent(&graph.owner)
        && live_connection_identity(&st, &route.connection_id)
            == Some((graph.owner.clone(), graph.owner_instance.clone()))
    {
        let conn = route.connection_id.clone();
        return Ok((
            conn.clone(),
            GraphExecIdentityGuard {
                state: Arc::clone(state),
                conn_id: conn,
                installed: false,
            },
        ));
    }
    let synthetic = format!("graph-exec:{}:{}", graph.graph_id, step_id);
    st.graph_exec_identities.insert(
        synthetic.clone(),
        (
            graph.owner.clone(),
            graph.owner_instance.clone(),
            graph.communication_project.clone(),
        ),
    );
    Ok((
        synthetic.clone(),
        GraphExecIdentityGuard {
            state: Arc::clone(state),
            conn_id: synthetic,
            installed: true,
        },
    ))
}

fn refusal_code(response: &DaemonToWrapper) -> Option<&str> {
    match response {
        DaemonToWrapper::NativeDelegationResult { result } if result["status"] == "refused" => {
            result["code"].as_str().or_else(|| result["error"].as_str())
        }
        _ => None,
    }
}

fn is_orthogonal_fallback_refusal(code: &str) -> bool {
    matches!(
        code,
        "provider_quota_exhausted"
            | "routing_candidate_unavailable"
            | "model_unavailable"
            | "start_recovery_exhausted"
    ) || code.starts_with("remote_start_failed:remote_start:ResourceLimit")
}

fn recoverable_start_task(response: &DaemonToWrapper) -> Option<(&str, &str)> {
    match response {
        DaemonToWrapper::NativeDelegationResult { result }
            if result["status"].as_str() == Some("starting") =>
        {
            let task_id = result["task_id"].as_str()?;
            let error = result["error"].as_str()?;
            super::native_delegation::is_recoverable_start_error(error).then_some((task_id, error))
        }
        _ => None,
    }
}

// Le refus de la nouvelle préparation peut masquer une tâche déjà créée.
// Conserver sa référence dans le diagnostic de chaque lot, sans la lier au
// créneau d'exécution ni présenter le refus comme une admission réussie.
fn describe_start_refusal(result: &mut Value, task_id: &str) {
    let Ok(id) = uuid::Uuid::parse_str(task_id) else {
        return;
    };
    let action = format!(
        "Suivez la tâche {id} avec bridget_task_status. Vérifiez la remise et l’arrêt. Ne rejouez pas le graphe."
    );
    let message = result["message"].as_str().unwrap_or_default();
    result["message"] = json!(format!("{action} {message}"));
    if result.get("next_action").is_none() {
        result["next_action"] = json!(action);
    }
}

fn stalled_start_task(
    response: &DaemonToWrapper,
    state: &Arc<Mutex<DaemonState>>,
) -> Option<(String, String)> {
    let DaemonToWrapper::NativeDelegationResult { result } = response else {
        return None;
    };
    if !matches!(result["status"].as_str(), Some("queued" | "starting")) {
        return None;
    }
    let task_id = result["task_id"].as_str()?;
    let st = state.lock().recover_poison();
    let task = st.delegation_store.get(task_id).ok().flatten()?;
    if !super::native_delegation::task_remote_start_stalled(&task) {
        return None;
    }
    let error = task
        .error
        .or_else(|| result["error"].as_str().map(str::to_owned))
        .unwrap_or_else(|| "remote_start_failed".into());
    Some((task_id.to_owned(), error))
}

fn fallback_request_id(request_id: &str) -> String {
    const SUFFIX: &str = "-orth-fb";
    if request_id.len() + SUFFIX.len() <= 128 {
        return format!("{request_id}{SUFFIX}");
    }
    let keep = 128usize.saturating_sub(SUFFIX.len());
    let boundary = request_id.floor_char_boundary(keep);
    format!("{}{SUFFIX}", &request_id[..boundary])
}

/// Admet une délégation de graphe avec :
/// 1) Rejeu strict borné sur refus transitoire `admission_pending` (jusqu'à 8 essais,
///    ~15 s max, hors mutex) pour rejoindre une admission déjà en cours sans créer de doublon ;
/// 2) Rejeu strict automatique `start_recovery_v1` (jusqu'à 3 reprises bornées hors mutex)
///    lorsque `remote_start` échoue avant remise sur un refus de capacité récupérable
///    (ex. `remote_start_failed:remote_start:ResourceLimit:cause=inbound_queue`), suivi
///    d'une annulation propre et d'un refus explicite si la tâche reste figée en `starting` ;
/// 3) Un repli gracieux unique si `auto_orthogonal_fallback` est vrai et que le moteur
///    orthogonal auto-sélectionné est bloqué par quota, indisponibilité candidat ou
///    saturation de démarrage.
#[allow(clippy::too_many_arguments)]
fn admit_graph_delegation_with_retry(
    conn: &str,
    delegation: AutoDelegateV2,
    fact: Option<bridget_transport::protocol::ProviderPermissions>,
    thread: Option<&str>,
    permission_proof: Option<&bridget_transport::protocol::NativePermissionProof>,
    state: &Arc<Mutex<DaemonState>>,
    peer: Option<&std::os::unix::net::UnixStream>,
    producer_source: Option<&super::native_delegation::GraphProducerCommitSource>,
    auto_orthogonal_fallback: bool,
) -> (DaemonToWrapper, bool) {
    // ~40 s au total : couvre aussi le retour des liaisons après un redémarrage du maître.
    const PENDING_DELAYS_MS: &[u64] = &[
        400, 800, 1200, 1600, 2000, 2500, 3000, 3500, 5000, 8000, 12000,
    ];
    const START_RECOVERY_DELAYS_MS: &[u64] = &[1500, 3000, 5000];
    let call_once_with_pending = |del: &AutoDelegateV2| -> DaemonToWrapper {
        let mut resp = super::native_delegation::handle_with_fact_and_producer_commit_pub(
            conn,
            NativeDelegationRequest::AutoDelegateV2(del.clone()),
            fact.clone(),
            thread,
            permission_proof,
            state,
            peer,
            producer_source,
        );
        for &delay_ms in PENDING_DELAYS_MS {
            // Refus passagers : admission en cours, ou preuve/liaison d'origine pas
            // encore revenue (redémarrage du maître). Rejeu strict de la même clé.
            if !refusal_code(&resp).is_some_and(|c| {
                matches!(
                    c,
                    "admission_pending"
                        | "origin_proof_unavailable"
                        | "origin_proof_busy"
                        | "origin_binding_unavailable"
                        | "origin_worker_unavailable"
                        | "permission_attestation_unavailable"
                )
            }) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(delay_ms));
            resp = super::native_delegation::handle_with_fact_and_producer_commit_pub(
                conn,
                NativeDelegationRequest::AutoDelegateV2(del.clone()),
                fact.clone(),
                thread,
                permission_proof,
                state,
                peer,
                producer_source,
            );
        }
        resp
    };
    let cancel_if_stalled = |tid: &str| {
        let still_stalled = {
            let st = state.lock().recover_poison();
            st.delegation_store
                .get(tid)
                .ok()
                .flatten()
                .is_some_and(|t| super::native_delegation::task_remote_start_stalled(&t))
        };
        if still_stalled {
            let _ = super::native_delegation::handle_with_fact_pub(
                conn,
                NativeDelegationRequest::Cancel {
                    task_id: tid.to_string(),
                },
                fact.clone(),
                thread,
                permission_proof,
                state,
                peer,
            );
        }
    };
    let run_with_pending = |del: AutoDelegateV2| -> DaemonToWrapper {
        let mut resp = call_once_with_pending(&del);
        let mut tracked_task_id: Option<String> = None;
        if let Some((tid, _)) = recoverable_start_task(&resp) {
            tracked_task_id = Some(tid.to_owned());
            for &delay_ms in START_RECOVERY_DELAYS_MS {
                if recoverable_start_task(&resp).is_none() {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                resp = call_once_with_pending(&del);
                if let Some((next_tid, _)) = recoverable_start_task(&resp) {
                    tracked_task_id = Some(next_tid.to_owned());
                }
            }
        }
        if let Some((stalled_tid, err_code)) = stalled_start_task(&resp, state) {
            cancel_if_stalled(&stalled_tid);
            let mut result = json!({
                "version": 1,
                "status": "refused",
                "code": err_code,
                "scope": "this_task",
                "message": format!("Le démarrage distant de l’étape a échoué ({err_code}) malgré les reprises."),
            });
            describe_start_refusal(&mut result, &stalled_tid);
            return DaemonToWrapper::NativeDelegationResult { result };
        }
        if refusal_code(&resp).is_some()
            && let Some(tid) = tracked_task_id
        {
            cancel_if_stalled(&tid);
            if let DaemonToWrapper::NativeDelegationResult { result } = &mut resp {
                describe_start_refusal(result, &tid);
            }
        }
        resp
    };

    let response = run_with_pending(delegation.clone());
    if auto_orthogonal_fallback
        && delegation.engine.is_some()
        && refusal_code(&response).is_some_and(is_orthogonal_fallback_refusal)
    {
        let mut relaxed = delegation;
        relaxed.request_id = fallback_request_id(&relaxed.request_id);
        relaxed.engine = None;
        relaxed.model = None;
        relaxed.effort = None;
        relaxed.tier = None;
        let fallback_resp = run_with_pending(relaxed);
        return (fallback_resp, true);
    }
    (response, false)
}

/// Rejeu borné sur `Continue` quand l'admission précédente est encore en transition
/// (`admission_pending`), pour éviter de jeter un worker chaud inutilement.
fn continue_graph_task_with_retry(
    conn: &str,
    task_id: String,
    request_id: String,
    task: String,
    fact: Option<bridget_transport::protocol::ProviderPermissions>,
    state: &Arc<Mutex<DaemonState>>,
) -> DaemonToWrapper {
    const DELAYS_MS: &[u64] = &[400, 800, 1200];
    let mut resp = super::native_delegation::handle_with_fact_pub(
        conn,
        NativeDelegationRequest::Continue {
            task_id: task_id.clone(),
            request_id: request_id.clone(),
            task: task.clone(),
            brief: None,
        },
        fact.clone(),
        None,
        None,
        state,
        None,
    );
    for &delay_ms in DELAYS_MS {
        if refusal_code(&resp) != Some("admission_pending") {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(delay_ms));
        resp = super::native_delegation::handle_with_fact_pub(
            conn,
            NativeDelegationRequest::Continue {
                task_id: task_id.clone(),
                request_id: request_id.clone(),
                task: task.clone(),
                brief: None,
            },
            fact.clone(),
            None,
            None,
            state,
            None,
        );
    }
    resp
}

fn cancel_task_for_graph(
    graph: &NativeGraphRecord,
    task_id: &str,
    state: &Arc<Mutex<DaemonState>>,
) -> Result<(), String> {
    let (exec_conn, _guard) = prepare_exec_conn(graph, &format!("cancel-{task_id}"), state)?;
    let resp = super::native_delegation::handle_with_fact_pub(
        &exec_conn,
        NativeDelegationRequest::Cancel {
            task_id: task_id.to_string(),
        },
        graph.attested_permissions.clone(),
        None,
        None,
        state,
        None,
    );
    if let DaemonToWrapper::NativeDelegationResult { result } = resp
        && result.get("status").and_then(Value::as_str) == Some("refused")
    {
        let code = result
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or("cancel_refused");
        return Err(code.to_string());
    }
    Ok(())
}

enum GraphLaunchJob {
    StepGitJoin {
        graph_id: String,
        step_id: String,
        launch_key: String,
        repo_cwd: std::path::PathBuf,
        upstream_commits: Vec<String>,
        root_origin: Option<String>,
        remote_sources: Vec<super::graph_git_train::RemoteCommitSource>,
        local_machine: String,
        requested_project: Option<String>,
    },
    StepStart {
        graph: NativeGraphRecord,
        idx: usize,
        delegation: AutoDelegateV2,
        producer_source: Option<super::native_delegation::GraphProducerCommitSource>,
    },
    PreVerifyGuards {
        graph_id: String,
        step_id: String,
        launch_key: String,
        input: PreparedPreVerifyGuards,
    },
    ConvergenceGate {
        graph: NativeGraphRecord,
        idx: usize,
        tier: u8,
        iteration: u8,
        producer_task_id: Option<String>,
        joined_repo_cwd: Option<std::path::PathBuf>,
        expected_commit: String,
        gate: GraphDeterministicGate,
    },
    ConvergenceVerify {
        graph: NativeGraphRecord,
        idx: usize,
        tier: u8,
        iteration: u8,
        launch_key: String,
        delegation: AutoDelegateV2,
        producer_source: Option<super::native_delegation::GraphProducerCommitSource>,
        auto_orthogonal: bool,
    },
    ConvergenceNextProduce {
        graph: NativeGraphRecord,
        idx: usize,
        tier: u8,
        iteration: u8,
        continue_task_id: Option<String>,
        continue_request_id: String,
        continue_task: String,
        fallback_delegation: AutoDelegateV2,
        producer_source: Option<super::native_delegation::GraphProducerCommitSource>,
    },
    MapItemDispatch {
        graph: NativeGraphRecord,
        idx: usize,
        item_index: usize,
        slot_id: u8,
        continue_task_id: Option<String>,
        continue_request_id: String,
        continue_task: String,
        fallback_delegation: AutoDelegateV2,
    },
    EscalationCandidateProduce {
        graph: NativeGraphRecord,
        idx: usize,
        candidate_id: u8,
        delegation: AutoDelegateV2,
        producer_source: Option<super::native_delegation::GraphProducerCommitSource>,
    },
    EscalationCandidateGate {
        graph: NativeGraphRecord,
        idx: usize,
        candidate_id: u8,
        producer_task_id: String,
        expected_commit: String,
        gate: GraphDeterministicGate,
    },
    EscalationCandidateVerify {
        graph: NativeGraphRecord,
        idx: usize,
        candidate_id: u8,
        delegation: AutoDelegateV2,
        producer_source: Option<super::native_delegation::GraphProducerCommitSource>,
        auto_orthogonal: bool,
    },
    GraphLand {
        graph_id: String,
        launch_key: String,
        prepared: PreparedGraphLand,
    },
}

/// Appelé à chaque cadence du daemon (`native_delegation::tick`).
/// Coût quasi nul quand aucun graphe n'est actif.
fn build_graph_presence_events(
    graph: &NativeGraphRecord,
    now: i64,
) -> Vec<crate::kairn_bridge::KairnPresenceEvent> {
    let mut events = Vec::new();
    let mut seen_keys = std::collections::BTreeSet::<(String, String)>::new();
    let console_url = Some(graph_console_url(&graph.graph_id));
    let active_step = graph
        .steps
        .iter()
        .find(|s| matches!(s.state.as_str(), "running" | "launching"));

    let derive_state = |step: Option<&NativeGraphStepRecord>| -> (String, Option<String>, Option<u32>, Option<u32>) {
        if graph.state != "running" {
            return ("finished".into(), None, None, None);
        }
        if let Some(s) = step {
            if let Some(cs) = s.convergence_state.as_ref() {
                return (
                    "converging".into(),
                    Some(cs.phase.clone()),
                    Some(u32::from(cs.current_iteration)),
                    Some(u32::from(cs.total_max_iterations.max(cs.max_iterations))),
                );
            }
            if s.state == "launching" {
                return ("starting".into(), Some("launching".into()), None, None);
            }
            return ("running".into(), Some(s.step_id.clone()), None, None);
        }
        ("running".into(), None, None, None)
    };

    if let Some(ref rref) = graph.roadmap_ref {
        let key = (rref.project_id.clone(), rref.item_id.clone());
        if seen_keys.insert(key) {
            let (state, phase, iteration, max_iterations) = derive_state(active_step);
            events.push(crate::kairn_bridge::KairnPresenceEvent {
                project_id: rref.project_id.clone(),
                item_id: rref.item_id.clone(),
                state,
                phase,
                iteration,
                max_iterations,
                agent_id: graph.owner.clone(),
                graph_id: Some(graph.graph_id.clone()),
                task_id: active_step.and_then(|s| s.task_id.clone()),
                console_url: console_url.clone(),
                observed_at: now,
                graph: Some(build_presence_graph_summary(graph)),
            });
        }
    }

    for step in &graph.steps {
        let Some(ref rref) = step.delegation.roadmap_ref else {
            continue;
        };
        let key = (rref.project_id.clone(), rref.item_id.clone());
        if !seen_keys.insert(key) {
            continue;
        }
        let step_state = if graph.state != "running" || step_is_terminal(&step.state) {
            ("finished".into(), None, None, None)
        } else if matches!(step.state.as_str(), "running" | "launching") {
            derive_state(Some(step))
        } else {
            continue;
        };
        events.push(crate::kairn_bridge::KairnPresenceEvent {
            project_id: rref.project_id.clone(),
            item_id: rref.item_id.clone(),
            state: step_state.0,
            phase: step_state.1,
            iteration: step_state.2,
            max_iterations: step_state.3,
            agent_id: graph.owner.clone(),
            graph_id: Some(graph.graph_id.clone()),
            task_id: step.task_id.clone(),
            console_url: console_url.clone(),
            observed_at: now,
            graph: Some(build_presence_graph_summary(graph)),
        });
    }
    events
}

fn humanize_step_id(step_id: &str) -> String {
    let cleaned = step_id.replace(['-', '_'], " ");
    let mut chars = cleaned.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => "Etape".into(),
    }
}

fn build_presence_graph_summary(
    graph: &NativeGraphRecord,
) -> crate::kairn_bridge::KairnPresenceGraph {
    let fallback_title = format!(
        "Graphe {}",
        graph.graph_id.chars().take(18).collect::<String>()
    );
    let title = crate::kairn_bridge::sanitize_kairn_label(
        graph.title.as_deref().unwrap_or(""),
        &fallback_title,
    );
    let status = match graph.state.as_str() {
        "pending" => "pending",
        "running" => "running",
        "completed" => "completed",
        "partial_failure" => "partial_failure",
        "failed" => "failed",
        "cancelled" => "cancelled",
        _ => "running",
    }
    .to_string();

    let completed_ids: std::collections::BTreeSet<&str> = graph
        .steps
        .iter()
        .filter(|s| s.state == "completed")
        .map(|s| s.step_id.as_str())
        .collect();

    let steps = graph
        .steps
        .iter()
        .take(16)
        .map(|step| {
            let fallback_label = humanize_step_id(&step.step_id);
            let raw_objective = step
                .delegation
                .brief
                .as_ref()
                .and_then(|b| b.get("objective"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let label = crate::kairn_bridge::sanitize_kairn_label(raw_objective, &fallback_label);
            let step_status = match step.state.as_str() {
                "running" if step.convergence_state.is_some() => "converging",
                "running" | "launching" => "running",
                "waiting_dependencies" => {
                    if step
                        .depends_on
                        .iter()
                        .all(|d| completed_ids.contains(d.as_str()))
                    {
                        "ready"
                    } else {
                        "pending"
                    }
                }
                "completed" => "completed",
                "failed" => "failed",
                "cancelled" => "cancelled",
                s if s.starts_with("skipped") => "skipped",
                _ => "pending",
            }
            .to_string();
            let phase = if let Some(cs) = step.convergence_state.as_ref() {
                Some(cs.phase.clone())
            } else if step.state == "launching" {
                Some("launching".into())
            } else {
                None
            };
            let iteration = step
                .convergence_state
                .as_ref()
                .map(|cs| u32::from(cs.current_iteration));
            let max_iterations = step
                .convergence_state
                .as_ref()
                .map(|cs| u32::from(cs.total_max_iterations.max(cs.max_iterations)));
            crate::kairn_bridge::KairnPresenceGraphStep {
                step_id: step.step_id.clone(),
                label,
                status: step_status,
                depends_on: step.depends_on.iter().take(16).cloned().collect(),
                phase,
                iteration,
                max_iterations,
            }
        })
        .collect();

    crate::kairn_bridge::KairnPresenceGraph {
        title,
        status,
        steps,
    }
}

/// Pilotage humain local du pont Kairn sur le daemon (Spec 324 Lot 4).
/// Ne garde jamais le verrou `DaemonState` pendant un appel reseau ou fichier.
pub(super) fn handle_kairn_bridge(
    conn: &str,
    action: bridget_transport::protocol::KairnBridgeAction,
    state: &Arc<Mutex<DaemonState>>,
) -> Value {
    {
        let st = state.lock().recover_poison();
        if let Err(refusal) = require_local_control_principal(&st, conn) {
            return refusal;
        }
    }
    use bridget_transport::protocol::KairnBridgeAction;
    match action {
        KairnBridgeAction::Status => json!({
            "status": "ok",
            "kairn_bridge": crate::kairn_bridge::bridge_status_nonblocking(),
        }),
        KairnBridgeAction::Save { base_url, token } => {
            match crate::kairn_bridge::save_and_reload(base_url, token) {
                Ok(bridge) => json!({
                    "status": "ok",
                    "kairn_bridge": bridge,
                }),
                Err(err) => graph_failure("kairn_bridge_invalid", &err),
            }
        }
        KairnBridgeAction::Test { base_url, token } => {
            match crate::kairn_bridge::test_connection(base_url, token) {
                Ok(test) => json!({
                    "status": "ok",
                    "test": test,
                    "kairn_bridge": crate::kairn_bridge::bridge_status_nonblocking(),
                }),
                Err(err) => graph_failure("kairn_bridge_invalid", &err),
            }
        }
        KairnBridgeAction::Unlink => match crate::kairn_bridge::unlink_and_reload() {
            Ok(bridge) => json!({
                "status": "ok",
                "kairn_bridge": bridge,
            }),
            Err(err) => graph_failure("kairn_bridge_unlink_failed", &err),
        },
    }
}

fn maybe_send_graph_terminal_notice(
    st: &mut DaemonState,
    graph: &mut NativeGraphRecord,
    controls: &mut Vec<DeferredControl>,
) -> bool {
    if graph.state == "running" || graph.notice_sent {
        return false;
    }
    let parent_live = st
        .router
        .get_agent(&graph.owner)
        .and_then(|route| st.conn_instances.get(&route.connection_id))
        == Some(&graph.owner_instance)
        && st
            .presences
            .get(&graph.owner_instance)
            .is_some_and(|p| matches!(p.state.as_str(), "connected" | "busy"));
    if !parent_live {
        return false;
    }
    let prefix = if graph.state == "completed" {
        "native-graph-result"
    } else {
        "native-graph-failure"
    };
    let raw_summary = format_graph_summary_message(graph);
    let safe_gid: String = graph
        .graph_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let header = format!(
        "[Bridget : synthèse compacte de graphe] graph_id={} · état={} · étapes={}",
        graph.graph_id,
        graph.state,
        graph.steps.len()
    );
    let footer = format!("lire bridget_graph_status(graph_id=\"{}\")", graph.graph_id);
    let notice_body = super::native_delegation::persist_and_compact_parent_notice(
        &st.db_path,
        &format!("graph-{safe_gid}.md"),
        &header,
        &footer,
        &raw_summary,
    );
    let mut notice = bridget_core::BridgetMessage::new(&graph.owner, &graph.owner, notice_body);
    notice.id = format!("{prefix}-{}", graph.graph_id);
    notice.origin = Some(bridget_core::MessageOrigin::System);
    notice.intent = graph_terminal_notice_intent(&graph.state);
    let outcome = super::native_delegation::send_as(
        st,
        &graph.owner,
        &graph.owner_instance,
        &graph.graph_id,
        notice,
        graph.created_at,
        controls,
    );
    if matches!(
        outcome,
        DaemonToWrapper::IdempotencyResult {
            issue: IdempotencyIssue::Accepted { .. } | IdempotencyIssue::OutcomeUnknown { .. },
            ..
        }
    ) || matches!(
        &outcome,
        DaemonToWrapper::IdempotencyResult {
            issue: IdempotencyIssue::Rejected { category, .. },
            ..
        } if category == "information_id_conflict"
    ) {
        graph.notice_sent = true;
        true
    } else {
        false
    }
}

pub(super) fn tick(state: &Arc<Mutex<DaemonState>>) {
    let mut launches: Vec<GraphLaunchJob> = Vec::new();
    let mut cancellations: Vec<(NativeGraphRecord, String)> = Vec::new();
    let mut controls = Vec::new();
    let mut presence_events = Vec::new();

    {
        let waiting = std::time::Instant::now();
        let mut st = state.lock().recover_poison();
        let locked = std::time::Instant::now();
        let control = match crate::referent_control::read(st.store.connection()) {
            Ok(c) => c,
            Err(_) => {
                warn!("Suivi des graphes suspendu pour ce cycle : contrôle de pause illisible");
                return;
            }
        };
        let Ok(graphs) = st.delegation_store.active_graphs() else {
            warn!("Suivi des graphes suspendu pour ce cycle : lecture des graphes impossible");
            return;
        };
        if graphs.is_empty() {
            st.delegation_store
                .graph_cycle_at
                .set(Some(unix_timestamp()));
            return;
        }
        let count = graphs.len();
        let loaded = locked.elapsed();
        let now = unix_timestamp();

        for mut graph in graphs {
            let (mut dirty, sync_cancels) = sync_steps_from_tasks(&st, &mut graph, now);
            for tid in sync_cancels {
                cancellations.push((graph.clone(), tid));
            }
            let prev_state = graph.state.clone();
            let to_cancel = propagate_graph_state(&mut graph, now);
            if graph.state != prev_state || !to_cancel.is_empty() {
                dirty = true;
            }
            for tid in to_cancel {
                cancellations.push((graph.clone(), tid));
            }

            if graph.state == "running" && !control.paused {
                if recover_orphaned_launching_steps(&mut graph, &st.graph_launching_steps) {
                    dirty = true;
                }
                let ready_ids = ready_waiting_steps(&graph);
                for step_id in ready_ids {
                    if graph
                        .steps
                        .iter()
                        .find(|s| s.step_id == step_id)
                        .and_then(|s| s.start_not_before)
                        .is_some_and(|after| now < after)
                    {
                        continue;
                    }
                    let launch_key = format!("{}:{}:start:1", graph.graph_id, step_id);
                    if !st.graph_launching_steps.insert(launch_key.clone()) {
                        continue;
                    }
                    if let Some(idx) = graph.steps.iter().position(|s| s.step_id == step_id) {
                        if let Some(map_spec) = graph.steps[idx].map.clone() {
                            st.graph_launching_steps.remove(&launch_key);
                            resolve_graph_step_tier_or_pin(
                                &st,
                                graph.steps[idx].model_tier,
                                &mut graph.steps[idx].delegation,
                            );
                            let (enriched_task, bb_reads) = build_enriched_step_task(
                                &graph.steps[idx],
                                &graph.steps,
                                &graph.blackboard,
                            );
                            graph.steps[idx].delegation.task = enriched_task;
                            graph.steps[idx].blackboard_reads_injected = bb_reads;
                            graph.steps[idx].map_state = Some(init_map_state(&map_spec));
                            graph.steps[idx].state = "running".into();
                            graph.steps[idx].started_at = Some(now);
                            dirty = true;
                            continue;
                        }
                        if !graph.steps[idx].merge_from_steps.is_empty()
                            && graph.steps[idx].joined_commit.is_none()
                        {
                            st.graph_launching_steps.remove(&launch_key);
                            let join_key = format!("{}:{}:git_join", graph.graph_id, step_id);
                            if !st.graph_launching_steps.insert(join_key.clone()) {
                                continue;
                            }
                            match prepare_step_git_join_inputs(
                                &graph.steps,
                                &st.delegation_store,
                                &st.registry,
                                idx,
                            ) {
                                Ok((repo_cwd, upstream_commits, root_origin)) => {
                                    launches.push(GraphLaunchJob::StepGitJoin {
                                        graph_id: graph.graph_id.clone(),
                                        step_id: step_id.clone(),
                                        launch_key: join_key,
                                        repo_cwd,
                                        upstream_commits,
                                        root_origin,
                                        remote_sources: collect_join_remote_sources(
                                            &graph.steps,
                                            &st.delegation_store,
                                            idx,
                                        ),
                                        local_machine: st.host.clone(),
                                        requested_project: graph.steps[idx]
                                            .delegation
                                            .project_id
                                            .clone(),
                                    });
                                    continue;
                                }
                                Err(err_msg) => {
                                    st.graph_launching_steps.remove(&join_key);
                                    graph.steps[idx].state = "failed".into();
                                    graph.steps[idx].error = Some(err_msg);
                                    graph.steps[idx].started_at.get_or_insert(now);
                                    graph.steps[idx].finished_at = Some(now);
                                    let _ = propagate_graph_state(&mut graph, now);
                                    dirty = true;
                                    continue;
                                }
                            }
                        }
                        let mut delegation = graph.steps[idx].delegation.clone();
                        // Reprise après redémarrage entre persistance `native_delegations` et mise à jour graphe :
                        // adopter la tâche déjà créée pour `(owner, request_id)` sans ré-admission ni double budget.
                        if let Ok(Some(tid)) =
                            st.delegation_store.find_task_id_by_owner_and_request_id(
                                &graph.owner,
                                &delegation.request_id,
                            )
                        {
                            st.graph_launching_steps.remove(&launch_key);
                            let suppress =
                                graph.notify_policy == GraphNotifyPolicy::OnGraphDoneOrFailure;
                            adopt_step_start_task_locked(
                                &mut graph, idx, &step_id, &tid, suppress, &st, now,
                            );
                            dirty = true;
                            continue;
                        }
                        let mut producer_source = None;
                        if let Some(parent_id) = graph.steps[idx].base_from_step.clone() {
                            match resolve_step_base_from_parent(
                                &graph.steps,
                                &st.delegation_store,
                                &graph.owner,
                                &step_id,
                                &parent_id,
                                &mut delegation,
                            ) {
                                Ok((parent_commit, root_origin, ps)) => {
                                    graph.steps[idx].origin_base_commit = root_origin;
                                    apply_commit_to_delegation(
                                        &mut graph.steps[idx].delegation,
                                        Some(&parent_commit),
                                    );
                                    graph.steps[idx].delegation.machine_id =
                                        delegation.machine_id.clone();
                                    graph.steps[idx].delegation.pin = delegation.pin.clone();
                                    producer_source = ps;
                                }
                                Err(err_msg) => {
                                    st.graph_launching_steps.remove(&launch_key);
                                    graph.steps[idx].state = "failed".into();
                                    graph.steps[idx].error = Some(err_msg);
                                    graph.steps[idx].started_at.get_or_insert(now);
                                    graph.steps[idx].finished_at = Some(now);
                                    let _ = propagate_graph_state(&mut graph, now);
                                    dirty = true;
                                    continue;
                                }
                            }
                        } else if graph.steps[idx].joined_commit.is_some() {
                            let joined = graph.steps[idx].joined_commit.clone();
                            let ps = resolve_joined_commit_source_for_step(
                                &graph.steps,
                                &st.delegation_store,
                                &graph.owner,
                                &graph.steps[idx],
                                graph.steps[idx].origin_base_commit.as_deref(),
                                joined.as_deref(),
                                &mut delegation,
                            );
                            if ps.is_some() {
                                graph.steps[idx].delegation.machine_id =
                                    delegation.machine_id.clone();
                                graph.steps[idx].delegation.pin = delegation.pin.clone();
                            }
                            producer_source = ps;
                        }
                        resolve_graph_step_tier_or_pin(
                            &st,
                            graph.steps[idx].model_tier,
                            &mut delegation,
                        );
                        let is_frontier =
                            step_is_frontier_launch(graph.steps[idx].model_tier, 0, &delegation);
                        if let Err(reason) = check_graph_budget(&graph, is_frontier, now) {
                            st.graph_launching_steps.remove(&launch_key);
                            fail_step_budget_exhausted(&mut graph, idx, reason, now);
                            dirty = true;
                            continue;
                        }
                        consume_graph_budget(&mut graph, is_frontier);
                        let (enriched_task, bb_reads) = build_enriched_step_task(
                            &graph.steps[idx],
                            &graph.steps,
                            &graph.blackboard,
                        );
                        pin_worktree_base_ref(&mut delegation);
                        delegation.task = enriched_task;
                        if graph.steps[idx].convergence.is_some() {
                            ensure_convergence_producer_keep_alive(&mut delegation);
                        }
                        graph.steps[idx].blackboard_reads_injected = bb_reads;
                        graph.steps[idx].delegation.engine = delegation.engine.clone();
                        graph.steps[idx].delegation.model = delegation.model.clone();
                        graph.steps[idx].delegation.effort = delegation.effort.clone();
                        graph.steps[idx].state = "launching".into();
                        dirty = true;
                        launches.push(GraphLaunchJob::StepStart {
                            graph: graph.clone(),
                            idx,
                            delegation,
                            producer_source,
                        });
                    }
                }

                // Ordonnancement Map-Reduce borné sur pool de workers chauds (Spec 317).
                for idx in 0..graph.steps.len() {
                    if graph.steps[idx].state != "running" || graph.steps[idx].map_state.is_none() {
                        continue;
                    }
                    let step_id = graph.steps[idx].step_id.clone();
                    // Reprise après redémarrage ou échec de spawn : tout item resté en `launching`
                    // sans clé active dans `graph_launching_steps` repasse `pending` et libère son slot.
                    if let Some(ms) = graph.steps[idx].map_state.as_mut() {
                        let mut freed_slots = Vec::new();
                        for it in &mut ms.items {
                            if it.state == "launching" {
                                let key =
                                    format!("{}:{}:map:item:{}", graph.graph_id, step_id, it.index);
                                if !st.graph_launching_steps.contains(&key) {
                                    it.state = "pending".into();
                                    if let Some(sid) = it.worker_slot.take() {
                                        freed_slots.push(sid);
                                    }
                                    dirty = true;
                                }
                            }
                        }
                        for sid in freed_slots {
                            if let Some(slot) =
                                ms.worker_slots.iter_mut().find(|s| s.slot_id == sid)
                            {
                                slot.busy = false;
                            }
                        }
                    }
                    let total_items = graph.steps[idx]
                        .map_state
                        .as_ref()
                        .map_or(0, |ms| ms.items.len());
                    let is_frontier = step_is_frontier_launch(
                        graph.steps[idx].model_tier,
                        0,
                        &graph.steps[idx].delegation,
                    );
                    loop {
                        let next_pair = graph.steps[idx].map_state.as_ref().and_then(|ms| {
                            let slot = ms.worker_slots.iter().find(|s| !s.busy)?;
                            let item = ms.items.iter().find(|it| {
                                it.state == "pending" && it.retry_after.is_none_or(|t| t <= now)
                            })?;
                            Some((
                                slot.slot_id,
                                if ms.reuse_workers {
                                    slot.task_id.clone()
                                } else {
                                    None
                                },
                                item.index,
                                item.item.clone(),
                                ms.reuse_workers,
                                map_item_new_mode(item.key_generation),
                            ))
                        });
                        let Some((
                            slot_id,
                            continue_task_id,
                            item_index,
                            item_text,
                            reuse_workers,
                            new_mode,
                        )) = next_pair
                        else {
                            break;
                        };
                        let launch_key =
                            format!("{}:{}:map:item:{}", graph.graph_id, step_id, item_index);
                        if !st.graph_launching_steps.insert(launch_key.clone()) {
                            break;
                        }
                        let fallback_req_id =
                            map_item_request_id(&graph.request_id, &step_id, item_index, &new_mode);
                        if let Ok(Some(tid)) = st
                            .delegation_store
                            .find_task_id_by_owner_and_request_id(&graph.owner, &fallback_req_id)
                        {
                            st.graph_launching_steps.remove(&launch_key);
                            let suppress =
                                graph.notify_policy == GraphNotifyPolicy::OnGraphDoneOrFailure;
                            if let Some(ms) = graph.steps[idx].map_state.as_mut() {
                                if let Some(slot) =
                                    ms.worker_slots.iter_mut().find(|s| s.slot_id == slot_id)
                                {
                                    slot.busy = true;
                                    slot.task_id = Some(tid.clone());
                                    slot.rounds_completed = 0;
                                }
                                if let Some(item) = ms.items.get_mut(item_index) {
                                    item.state = "running".into();
                                    item.task_id = Some(tid.clone());
                                    item.worker_slot = Some(slot_id);
                                    item.expected_round = 1;
                                    item.reused_worker = false;
                                    item.started_at.get_or_insert(now);
                                }
                            }
                            let _ = st.delegation_store.bind_graph_step_task(
                                &tid,
                                &graph.graph_id,
                                &step_id,
                                suppress,
                            );
                            dirty = true;
                            continue;
                        }
                        if let Err(reason) = check_graph_budget(&graph, is_frontier, now) {
                            st.graph_launching_steps.remove(&launch_key);
                            if let Some(ms) = graph.steps[idx].map_state.as_mut() {
                                for it in &mut ms.items {
                                    if it.state == "pending" {
                                        it.state = "failed".into();
                                        it.finished_at = Some(now);
                                        it.error = Some(format!("budget_exhausted:{reason}"));
                                    }
                                }
                            }
                            let any_active =
                                graph.steps[idx].map_state.as_ref().is_some_and(|ms| {
                                    ms.items.iter().any(|it| {
                                        matches!(it.state.as_str(), "launching" | "running")
                                    })
                                });
                            if !any_active {
                                fail_step_budget_exhausted(&mut graph, idx, reason, now);
                            }
                            dirty = true;
                            break;
                        }
                        consume_graph_budget(&mut graph, is_frontier);
                        let continue_request_id =
                            map_item_request_id(&graph.request_id, &step_id, item_index, "cont");
                        let continue_task = build_map_item_task(
                            &graph.steps[idx].delegation.task,
                            &item_text,
                            item_index,
                            total_items,
                            true,
                        );
                        let mut fallback_del = graph.steps[idx].delegation.clone();
                        fallback_del.request_id =
                            map_item_request_id(&graph.request_id, &step_id, item_index, &new_mode);
                        fallback_del.task = build_map_item_task(
                            &graph.steps[idx].delegation.task,
                            &item_text,
                            item_index,
                            total_items,
                            false,
                        );
                        if reuse_workers {
                            ensure_convergence_producer_keep_alive(&mut fallback_del);
                        }
                        // Garantir des worktrees sans collision de branche entre items Map.
                        if total_items > 1
                            && let Some(WorkspaceRequest::Worktree { branch, .. }) =
                                &mut fallback_del.workspace
                        {
                            *branch = None;
                        }
                        pin_worktree_base_ref(&mut fallback_del);
                        if let Some(ms) = graph.steps[idx].map_state.as_mut() {
                            if let Some(slot) =
                                ms.worker_slots.iter_mut().find(|s| s.slot_id == slot_id)
                            {
                                slot.busy = true;
                            }
                            if let Some(item) = ms.items.get_mut(item_index) {
                                item.state = "launching".into();
                                item.worker_slot = Some(slot_id);
                                item.started_at = Some(now);
                            }
                        }
                        dirty = true;
                        launches.push(GraphLaunchJob::MapItemDispatch {
                            graph: graph.clone(),
                            idx,
                            item_index,
                            slot_id,
                            continue_task_id,
                            continue_request_id,
                            continue_task,
                            fallback_delegation: fallback_del,
                        });
                    }
                }

                // Transitions internes des étapes de convergence (`pending_gate` / `pending_verify` / `pending_produce`).
                for idx in 0..graph.steps.len() {
                    if graph.steps[idx].state != "running" {
                        continue;
                    }
                    let Some(conv) = graph.steps[idx].convergence.clone() else {
                        continue;
                    };
                    let Some(cs) = graph.steps[idx].convergence_state.clone() else {
                        continue;
                    };
                    let step_id = graph.steps[idx].step_id.clone();
                    if matches!(cs.phase.as_str(), "pending_guards" | "launching_guards") {
                        let launch_key = format!(
                            "{}:{}:guards:t{}:i{}",
                            graph.graph_id, step_id, cs.escalation_tier, cs.current_iteration
                        );
                        if !st.graph_launching_steps.insert(launch_key.clone()) {
                            continue;
                        }
                        let prepared_opt = cs
                            .producer_task_id
                            .as_deref()
                            .or(graph.steps[idx].task_id.as_deref())
                            .and_then(|tid| st.delegation_store.get(tid).ok().flatten())
                            .and_then(|ptask| {
                                prepare_pre_verify_guards_for_step(
                                    &graph.steps[idx],
                                    &ptask,
                                    cs.last_producer_commit.as_deref(),
                                )
                            });
                        if let Some(input) = prepared_opt {
                            if let Some(state_mut) = graph.steps[idx].convergence_state.as_mut() {
                                state_mut.phase = "launching_guards".into();
                            }
                            dirty = true;
                            launches.push(GraphLaunchJob::PreVerifyGuards {
                                graph_id: graph.graph_id.clone(),
                                step_id: step_id.clone(),
                                launch_key,
                                input,
                            });
                        } else {
                            st.graph_launching_steps.remove(&launch_key);
                            if let Some(state_mut) = graph.steps[idx].convergence_state.as_mut() {
                                state_mut.phase = if conv.gate.is_some() {
                                    "pending_gate".into()
                                } else {
                                    "pending_verify".into()
                                };
                            }
                            dirty = true;
                        }
                    } else if matches!(cs.phase.as_str(), "pending_gate" | "launching_gate")
                        && let Some(gate) = conv.gate.clone()
                    {
                        if cs.phase == "pending_gate"
                            && cs.gate_retry_after.is_some_and(|after| now < after)
                        {
                            continue;
                        }
                        let launch_key = format!(
                            "{}:{}:gate:t{}:i{}",
                            graph.graph_id, step_id, cs.escalation_tier, cs.current_iteration
                        );
                        if !st.graph_launching_steps.insert(launch_key) {
                            continue;
                        }
                        let expected_commit_opt = cs.last_producer_commit.clone();
                        let producer_tid_opt = cs.producer_task_id.clone();
                        let joined_cwd_opt =
                            if producer_tid_opt.is_none()
                                && (graph.steps[idx].git_join_only
                                    || !graph.steps[idx].merge_from_steps.is_empty())
                            {
                                Some(st.registry.resolve_local_repo_path(
                                    graph.steps[idx].delegation.cwd.trim(),
                                ))
                            } else {
                                None
                            };
                        let Some(expected_commit) = expected_commit_opt
                            .filter(|_| producer_tid_opt.is_some() || joined_cwd_opt.is_some())
                        else {
                            apply_gate_result(
                                &mut graph.steps[idx],
                                crate::deterministic_gate::GateExecOutput {
                                    passed: false,
                                    exit_code: None,
                                    timed_out: false,
                                    duration_ms: 0,
                                    output_excerpt: String::new(),
                                    unavailable_reason: Some(
                                        "tâche productrice ou commit absent pour la porte déterministe"
                                            .into(),
                                    ),
                                },
                                now,
                            );
                            dirty = true;
                            continue;
                        };
                        if let Some(state_mut) = graph.steps[idx].convergence_state.as_mut() {
                            state_mut.phase = "launching_gate".into();
                            state_mut.gate_retry_after = None;
                        }
                        dirty = true;
                        launches.push(GraphLaunchJob::ConvergenceGate {
                            graph: graph.clone(),
                            idx,
                            tier: cs.escalation_tier,
                            iteration: cs.current_iteration,
                            producer_task_id: producer_tid_opt,
                            joined_repo_cwd: joined_cwd_opt,
                            expected_commit,
                            gate,
                        });
                    } else if matches!(cs.phase.as_str(), "pending_verify" | "launching_verify") {
                        if cs.phase == "pending_verify"
                            && cs.verifier_retry_after.is_some_and(|after| now < after)
                        {
                            continue;
                        }
                        let producer_task_for_fam = cs
                            .producer_task_id
                            .as_deref()
                            .and_then(|ptid| st.delegation_store.get(ptid).ok().flatten());
                        let prod_fam_for_verify: String = producer_task_for_fam
                            .as_ref()
                            .map(|t| {
                                super::native_delegation::effective_engine_family(
                                    Some(&t.definition.command),
                                    task_effective_model(t),
                                )
                            })
                            .filter(|f| !f.is_empty())
                            .or_else(|| {
                                producer_task_for_fam.as_ref().and_then(|t| {
                                    let inferred = infer_engine_from_task(t);
                                    let f = super::native_delegation::effective_engine_family(
                                        Some(&inferred),
                                        task_effective_model(t),
                                    );
                                    (!f.is_empty()).then_some(f)
                                })
                            })
                            .or_else(|| {
                                let f = super::native_delegation::effective_engine_family(
                                    graph.steps[idx].delegation.engine.as_deref(),
                                    graph.steps[idx].delegation.model.as_deref(),
                                );
                                (!f.is_empty()).then_some(f)
                            })
                            .unwrap_or("")
                            .to_string();

                        let mut pre_verify_opt =
                            if cs.pre_verify_completed_iteration < cs.current_iteration {
                                effective_step_pre_verify_spec(&graph.steps[idx])
                            } else {
                                None
                            };
                        let mut pre_verify_resolved_del: Option<AutoDelegateV2> = None;
                        if let Some(ref pv) = pre_verify_opt {
                            let mut pv_probe = conv.verify.clone();
                            prepare_convergence_verify_delegation(
                                &graph.steps[idx].delegation,
                                graph.steps[idx].origin_base_commit.as_deref(),
                                cs.last_producer_commit.as_deref(),
                                &mut pv_probe,
                            );
                            let _ = resolve_convergence_producer_commit_source(
                                &st.delegation_store,
                                &graph.owner,
                                &graph.steps[idx].delegation,
                                graph.steps[idx].origin_base_commit.as_deref(),
                                &cs,
                                None,
                                &mut pv_probe,
                            )
                            .or_else(|| {
                                resolve_joined_commit_source_for_step(
                                    &graph.steps,
                                    &st.delegation_store,
                                    &graph.owner,
                                    &graph.steps[idx],
                                    graph.steps[idx].origin_base_commit.as_deref(),
                                    cs.last_producer_commit.as_deref(),
                                    &mut pv_probe,
                                )
                            });
                            pv_probe.model = None;
                            pv_probe.tier = None;
                            pv_probe.reply_timeout = Some(pv.reply_timeout_secs.clamp(30, 300));
                            let mut pv_excluded: Vec<&str> = cs
                                .verifier_exhausted_families
                                .iter()
                                .map(String::as_str)
                                .collect();
                            if pv.different_provider
                                && conv.different_provider
                                && !prod_fam_for_verify.is_empty()
                                && !pv_excluded.contains(&prod_fam_for_verify.as_str())
                            {
                                pv_excluded.push(prod_fam_for_verify.as_str());
                            }
                            // Le pré-vérificateur doit répondre en quelques minutes (180 s par
                            // défaut) ; GLM met en moyenne ~22 min par mission sur la flotte et
                            // échouait toujours à l'échéance, en gaspillant un tour.
                            if !pv_excluded.contains(&"glm") {
                                pv_excluded.push("glm");
                            }
                            if super::native_delegation::resolve_capability_class_excluding_pub(
                                &st,
                                &mut pv_probe,
                                pv.tier,
                                &pv_excluded,
                            ) {
                                pre_verify_resolved_del = Some(pv_probe);
                            } else {
                                // Fail-open immediat : aucun candidat de la classe rapide n'est
                                // declaré sur cette machine/famille orthogonale -> passer tout de
                                // suite au vérificateur principal dans le même tick.
                                pre_verify_opt = None;
                                if let Some(state_mut) = graph.steps[idx].convergence_state.as_mut()
                                {
                                    state_mut.pre_verify_active = false;
                                    state_mut.pre_verify_completed_iteration = cs.current_iteration;
                                }
                                dirty = true;
                            }
                        }
                        let is_pre_verify = pre_verify_opt.is_some();
                        let verify_phase_tag = if is_pre_verify {
                            "preverify".to_string()
                        } else if cs.verifier_start_retries == 0 {
                            "verify".to_string()
                        } else {
                            format!("verify-r{}", cs.verifier_start_retries)
                        };
                        // Une attente de place close l'admission refusée : clé neuve.
                        let verify_phase_tag = if cs.verifier_capacity_waits == 0 {
                            verify_phase_tag
                        } else {
                            format!("{verify_phase_tag}-w{}", cs.verifier_capacity_waits)
                        };
                        let launch_key = format!(
                            "{}:{}:{}:t{}:i{}",
                            graph.graph_id,
                            step_id,
                            verify_phase_tag,
                            cs.escalation_tier,
                            cs.current_iteration
                        );
                        if !st.graph_launching_steps.insert(launch_key.clone()) {
                            continue;
                        }
                        let mut verify_del =
                            pre_verify_resolved_del.unwrap_or_else(|| conv.verify.clone());
                        verify_del.request_id = convergence_step_request_id(
                            &graph.request_id,
                            &step_id,
                            cs.escalation_tier,
                            cs.current_iteration,
                            &verify_phase_tag,
                        );
                        // Reprise idempotente après redémarrage du coordinateur entre INSERT dans
                        // `native_delegations` et UPDATE de `native_delegation_graphs` : adopter la
                        // tâche vérificateur déjà persistée sans ré-admission (`envelope_mismatch`).
                        if let Ok(Some(tid)) =
                            st.delegation_store.find_task_id_by_owner_and_request_id(
                                &graph.owner,
                                &verify_del.request_id,
                            )
                        {
                            st.graph_launching_steps.remove(&launch_key);
                            let suppress =
                                graph.notify_policy == GraphNotifyPolicy::OnGraphDoneOrFailure;
                            graph.steps[idx].task_id = Some(tid.clone());
                            if let Some(state_mut) = graph.steps[idx].convergence_state.as_mut() {
                                state_mut.phase = "verifying".into();
                                state_mut.pre_verify_active = is_pre_verify;
                                state_mut.verifier_task_id = Some(tid.clone());
                                state_mut.verifier_retry_after = None;
                                if let Some(iter_rec) = state_mut.iterations.last_mut() {
                                    iter_rec.verifier_task_id = Some(tid.clone());
                                }
                            }
                            let _ = st.delegation_store.bind_graph_step_task(
                                &tid,
                                &graph.graph_id,
                                &step_id,
                                suppress,
                            );
                            dirty = true;
                            continue;
                        }
                        let verify_is_frontier = step_is_frontier_launch(None, 0, &verify_del);
                        if let Err(reason) = check_graph_budget(&graph, verify_is_frontier, now) {
                            st.graph_launching_steps.remove(&launch_key);
                            fail_step_budget_exhausted(&mut graph, idx, reason, now);
                            dirty = true;
                            continue;
                        }
                        prepare_convergence_verify_delegation(
                            &graph.steps[idx].delegation,
                            graph.steps[idx].origin_base_commit.as_deref(),
                            cs.last_producer_commit.as_deref(),
                            &mut verify_del,
                        );
                        let producer_source = resolve_convergence_producer_commit_source(
                            &st.delegation_store,
                            &graph.owner,
                            &graph.steps[idx].delegation,
                            graph.steps[idx].origin_base_commit.as_deref(),
                            &cs,
                            None,
                            &mut verify_del,
                        )
                        .or_else(|| {
                            resolve_joined_commit_source_for_step(
                                &graph.steps,
                                &st.delegation_store,
                                &graph.owner,
                                &graph.steps[idx],
                                graph.steps[idx].origin_base_commit.as_deref(),
                                cs.last_producer_commit.as_deref(),
                                &mut verify_del,
                            )
                        });
                        // Vérificateur orthogonal (`different_provider: true`) ou bascule après
                        // épuisement de quota (`verifier_exhausted_families`) : respecter la famille
                        // effective `(engine, model)` (ex. `claude/glm-5.4` = famille `"glm"`) et
                        // préférer le fournisseur sain ayant la meilleure marge réelle de quota.
                        let mut orthogonal_flag: Option<bool> = None;
                        let mut auto_orthogonal = is_pre_verify;
                        if conv.different_provider || !cs.verifier_exhausted_families.is_empty() {
                            let prod_fam = prod_fam_for_verify.as_str();
                            let verify_fam = super::native_delegation::effective_engine_family(
                                verify_del.engine.as_deref(),
                                verify_del.model.as_deref(),
                            );
                            let mut excluded: Vec<&str> = cs
                                .verifier_exhausted_families
                                .iter()
                                .map(String::as_str)
                                .collect();
                            let enforce_diff = conv.different_provider
                                && pre_verify_opt
                                    .as_ref()
                                    .is_none_or(|pv| pv.different_provider);
                            if enforce_diff && !prod_fam.is_empty() && !excluded.contains(&prod_fam)
                            {
                                excluded.push(prod_fam);
                            }
                            let explicit_ok = !verify_fam.is_empty()
                                && !excluded.contains(&verify_fam)
                                && (!enforce_diff
                                    || (!prod_fam.is_empty() && verify_fam != prod_fam));
                            if explicit_ok
                                && (is_pre_verify || cs.verifier_exhausted_families.is_empty())
                            {
                                orthogonal_flag =
                                    Some(!prod_fam.is_empty() && verify_fam != prod_fam);
                            } else if !cs.verifier_exhausted_families.is_empty()
                                && let Some(refusal) = graph.steps[idx]
                                    .task_id
                                    .as_deref()
                                    .and_then(|id| st.delegation_store.get(id).ok().flatten())
                                    .and_then(|t| t.error)
                                    .filter(|e| {
                                        super::native_delegation::workspace_trust_failure(e)
                                    })
                            {
                                // La vue est déjà alignée sur la machine du commit. Ne jamais
                                // revenir au moteur écarté par le repli sans contraintes.
                                let Some(family) = select_verifier_after_trust_refusal(
                                    &st,
                                    &mut verify_del,
                                    &excluded,
                                ) else {
                                    st.graph_launching_steps.remove(&launch_key);
                                    let step = &mut graph.steps[idx];
                                    step.state = "failed".into();
                                    step.finished_at = Some(now);
                                    step.error = Some(refusal);
                                    if let Some(state) = step.convergence_state.as_mut() {
                                        state.phase = "done".into();
                                        state.outcome = Some("failed".into());
                                        if let Some(iter) = state.iterations.last_mut() {
                                            iter.finished_at = Some(now);
                                        }
                                    }
                                    dirty = true;
                                    continue;
                                };
                                orthogonal_flag = Some(!prod_fam.is_empty() && family != prod_fam);
                                auto_orthogonal = false;
                            } else if !excluded.is_empty() {
                                // Choix automatique : écarter aussi les familles dont la relecture
                                // mesurée est aberrante (presque tout refusé au premier passage).
                                let calibrated = calibrated_out_verifier_families(&st);
                                let mut auto_excluded = excluded.clone();
                                for family in &calibrated {
                                    if !auto_excluded.contains(&family.as_str()) {
                                        auto_excluded.push(family.as_str());
                                    }
                                }
                                let pick = super::native_delegation::pick_diverse_healthy_engine_pick_for_machine_pub(
                                    &st,
                                    &auto_excluded,
                                    verify_del.machine_id.as_deref(),
                                )
                                .or_else(|| {
                                    super::native_delegation::pick_diverse_healthy_engine_pick_for_machine_pub(
                                        &st,
                                        &excluded,
                                        verify_del.machine_id.as_deref(),
                                    )
                                });
                                if let Some(pick) = pick {
                                    verify_del.engine = Some(pick.engine);
                                    verify_del.model = pick.model;
                                    verify_del.effort = None;
                                    verify_del.tier = None;
                                    orthogonal_flag =
                                        Some(!prod_fam.is_empty() && pick.family != prod_fam);
                                    auto_orthogonal = true;
                                } else {
                                    orthogonal_flag = Some(false);
                                }
                            } else if conv.different_provider {
                                orthogonal_flag = Some(false);
                            }
                        }
                        consume_graph_budget(&mut graph, verify_is_frontier);
                        let mut verify_base_template = verify_del.clone();
                        if let Some(ref pv) = pre_verify_opt {
                            verify_base_template.task = format!(
                                "[Pré-vérification rapide Classe {} - signalez uniquement les défauts évidents]\n{}",
                                pv.tier.as_str(),
                                verify_base_template.task
                            );
                        }
                        verify_del.task = build_verifier_task(
                            &graph.steps[idx],
                            &verify_base_template,
                            cs.current_iteration,
                            cs.max_iterations,
                        );
                        if let Some(state_mut) = graph.steps[idx].convergence_state.as_mut() {
                            state_mut.phase = "launching_verify".into();
                            state_mut.pre_verify_active = is_pre_verify;
                            state_mut.verifier_retry_after = None;
                            if let Some(iter_rec) = state_mut.iterations.last_mut() {
                                iter_rec.verifier_engine = verify_del.engine.clone();
                                iter_rec.verifier_model = verify_del.model.clone();
                                if orthogonal_flag.is_some() {
                                    iter_rec.verifier_orthogonal = orthogonal_flag;
                                }
                            }
                        }
                        dirty = true;
                        launches.push(GraphLaunchJob::ConvergenceVerify {
                            graph: graph.clone(),
                            idx,
                            tier: cs.escalation_tier,
                            iteration: cs.current_iteration,
                            launch_key,
                            delegation: verify_del,
                            producer_source,
                            auto_orthogonal,
                        });
                    } else if matches!(cs.phase.as_str(), "pending_produce" | "launching_produce") {
                        let launch_key = format!(
                            "{}:{}:produce:t{}:i{}",
                            graph.graph_id, step_id, cs.escalation_tier, cs.current_iteration
                        );
                        if !st.graph_launching_steps.insert(launch_key.clone()) {
                            continue;
                        }
                        let fallback_req_id = convergence_step_request_id(
                            &graph.request_id,
                            &step_id,
                            cs.escalation_tier,
                            cs.current_iteration,
                            "produce-new",
                        );
                        if let Ok(Some(tid)) = st
                            .delegation_store
                            .find_task_id_by_owner_and_request_id(&graph.owner, &fallback_req_id)
                        {
                            st.graph_launching_steps.remove(&launch_key);
                            let suppress =
                                graph.notify_policy == GraphNotifyPolicy::OnGraphDoneOrFailure;
                            adopt_convergence_next_produce_task_locked(
                                &mut graph,
                                idx,
                                &step_id,
                                cs.escalation_tier,
                                cs.current_iteration,
                                &tid,
                                suppress,
                                &st,
                                now,
                            );
                            dirty = true;
                            continue;
                        }
                        let produce_is_frontier = step_is_frontier_launch(
                            graph.steps[idx].model_tier,
                            cs.escalation_tier,
                            &graph.steps[idx].delegation,
                        );
                        if let Err(reason) = check_graph_budget(&graph, produce_is_frontier, now) {
                            st.graph_launching_steps.remove(&launch_key);
                            fail_step_budget_exhausted(&mut graph, idx, reason, now);
                            dirty = true;
                            continue;
                        }
                        consume_graph_budget(&mut graph, produce_is_frontier);
                        let (last_reason, last_points, from_gate) = cs
                            .iterations
                            .last()
                            .map(|it| {
                                (
                                    it.reason
                                        .as_deref()
                                        .unwrap_or("corrections demandées")
                                        .to_string(),
                                    it.blocking_points.clone(),
                                    it.verdict.as_deref() == Some("gate_failed"),
                                )
                            })
                            .unwrap_or_else(|| ("corrections demandées".into(), Vec::new(), false));
                        let continue_request_id = convergence_step_request_id(
                            &graph.request_id,
                            &step_id,
                            cs.escalation_tier,
                            cs.current_iteration,
                            "produce",
                        );
                        let continue_task = build_producer_revision_task(
                            &step_id,
                            cs.escalation_tier,
                            cs.current_iteration,
                            cs.max_iterations,
                            &last_reason,
                            &last_points,
                            &graph.steps[idx].delegation.task,
                            false,
                            from_gate,
                        );
                        let mut fallback_del = graph.steps[idx].delegation.clone();
                        // Appliquer les surcharges d'escalade sur tout lancement neuf du palier 1.
                        if cs.escalation_tier > 0
                            && let Some(esc) = conv.escalation.as_ref()
                        {
                            if let Some(eng) = esc.engine.as_ref() {
                                fallback_del.engine = Some(eng.clone());
                                if esc.model.is_none() {
                                    fallback_del.model = None;
                                }
                            }
                            if let Some(model) = esc.model.as_ref() {
                                fallback_del.model = Some(model.clone());
                            }
                            if let Some(effort) = esc.effort.as_ref() {
                                fallback_del.effort = Some(effort.clone());
                            }
                            if let Some(machine_id) = esc.machine_id.as_ref() {
                                fallback_del.machine_id = Some(machine_id.clone());
                            }
                        }
                        fallback_del.request_id = convergence_step_request_id(
                            &graph.request_id,
                            &step_id,
                            cs.escalation_tier,
                            cs.current_iteration,
                            "produce-new",
                        );
                        ensure_convergence_producer_keep_alive(&mut fallback_del);
                        if let Some(WorkspaceRequest::Worktree { branch, .. }) =
                            &mut fallback_del.workspace
                        {
                            *branch = None;
                        }
                        apply_commit_to_delegation(
                            &mut fallback_del,
                            cs.last_producer_commit.as_deref(),
                        );
                        let producer_source = resolve_convergence_producer_commit_source(
                            &st.delegation_store,
                            &graph.owner,
                            &graph.steps[idx].delegation,
                            graph.steps[idx].origin_base_commit.as_deref(),
                            &cs,
                            None,
                            &mut fallback_del,
                        )
                        .or_else(|| {
                            resolve_joined_commit_source_for_step(
                                &graph.steps,
                                &st.delegation_store,
                                &graph.owner,
                                &graph.steps[idx],
                                graph.steps[idx].origin_base_commit.as_deref(),
                                cs.last_producer_commit.as_deref(),
                                &mut fallback_del,
                            )
                        });
                        if fallback_del.engine.is_none() && fallback_del.model.is_none() {
                            resolve_graph_step_tier_or_pin(
                                &st,
                                graph.steps[idx].model_tier,
                                &mut fallback_del,
                            );
                        }
                        fallback_del.task = build_producer_revision_task(
                            &step_id,
                            cs.escalation_tier,
                            cs.current_iteration,
                            cs.max_iterations,
                            &last_reason,
                            &last_points,
                            &graph.steps[idx].delegation.task,
                            true,
                            from_gate,
                        );
                        if let Some(state_mut) = graph.steps[idx].convergence_state.as_mut() {
                            state_mut.phase = "launching_produce".into();
                        }
                        dirty = true;
                        launches.push(GraphLaunchJob::ConvergenceNextProduce {
                            graph: graph.clone(),
                            idx,
                            tier: cs.escalation_tier,
                            iteration: cs.current_iteration,
                            continue_task_id: cs.producer_task_id.clone(),
                            continue_request_id,
                            continue_task,
                            fallback_delegation: fallback_del,
                            producer_source,
                        });
                    } else if cs.phase == "escalating_candidates" {
                        // Escalade Best-of-N bornée (Spec 317) : candidats indépendants en parallèle,
                        // diversifiés par fournisseur sain, filtrés par gate avant verify.
                        let (last_reason, last_points, from_gate) = cs
                            .iterations
                            .last()
                            .map(|it| {
                                (
                                    it.reason
                                        .as_deref()
                                        .unwrap_or("escalade parallèle sur blocage")
                                        .to_string(),
                                    it.blocking_points.clone(),
                                    it.verdict.as_deref() == Some("gate_failed"),
                                )
                            })
                            .unwrap_or_else(|| {
                                ("escalade parallèle sur blocage".into(), Vec::new(), false)
                            });
                        let mut used_families: Vec<String> = cs
                            .escalation_candidates
                            .iter()
                            .filter_map(|c| c.engine.as_deref())
                            .map(super::native_delegation::normalize_engine_family)
                            .filter(|f| !f.is_empty())
                            .map(str::to_string)
                            .collect();
                        let total_cands = cs.escalation_candidates.len();
                        for c_idx in 0..total_cands {
                            if graph.steps[idx].state != "running" {
                                break;
                            }
                            let cand = match graph.steps[idx]
                                .convergence_state
                                .as_ref()
                                .and_then(|s| s.escalation_candidates.get(c_idx))
                            {
                                Some(c) => c.clone(),
                                None => break,
                            };
                            let cid = cand.candidate_id;
                            match cand.phase.as_str() {
                                "launching_produce" => {
                                    let launch_key = format!(
                                        "{}:{}:esc_cand:{}:produce",
                                        graph.graph_id, step_id, cid
                                    );
                                    if !st.graph_launching_steps.contains(&launch_key)
                                        && let Some(cs_mut) =
                                            graph.steps[idx].convergence_state.as_mut()
                                        && let Some(c_mut) =
                                            cs_mut.escalation_candidates.get_mut(c_idx)
                                    {
                                        c_mut.phase = "pending_produce".into();
                                        dirty = true;
                                    }
                                }
                                "launching_gate" => {
                                    let launch_key = format!(
                                        "{}:{}:esc_cand:{}:gate",
                                        graph.graph_id, step_id, cid
                                    );
                                    if !st.graph_launching_steps.contains(&launch_key)
                                        && let Some(cs_mut) =
                                            graph.steps[idx].convergence_state.as_mut()
                                        && let Some(c_mut) =
                                            cs_mut.escalation_candidates.get_mut(c_idx)
                                    {
                                        c_mut.phase = "pending_gate".into();
                                        dirty = true;
                                    }
                                }
                                "launching_verify" => {
                                    let launch_key = format!(
                                        "{}:{}:esc_cand:{}:verify",
                                        graph.graph_id, step_id, cid
                                    );
                                    if !st.graph_launching_steps.contains(&launch_key)
                                        && let Some(cs_mut) =
                                            graph.steps[idx].convergence_state.as_mut()
                                        && let Some(c_mut) =
                                            cs_mut.escalation_candidates.get_mut(c_idx)
                                    {
                                        c_mut.phase = "pending_verify".into();
                                        dirty = true;
                                    }
                                }
                                "pending_produce" => {
                                    let launch_key = format!(
                                        "{}:{}:esc_cand:{}:produce",
                                        graph.graph_id, step_id, cid
                                    );
                                    if !st.graph_launching_steps.insert(launch_key.clone()) {
                                        continue;
                                    }
                                    let cand_prod_req_id = convergence_step_request_id(
                                        &graph.request_id,
                                        &step_id,
                                        1,
                                        cs.current_iteration,
                                        &format!("cand{cid}-prod"),
                                    );
                                    if let Ok(Some(tid)) =
                                        st.delegation_store.find_task_id_by_owner_and_request_id(
                                            &graph.owner,
                                            &cand_prod_req_id,
                                        )
                                    {
                                        st.graph_launching_steps.remove(&launch_key);
                                        let suppress = graph.notify_policy
                                            == GraphNotifyPolicy::OnGraphDoneOrFailure;
                                        if let Some(cs_mut) =
                                            graph.steps[idx].convergence_state.as_mut()
                                            && let Some(c_mut) =
                                                cs_mut.escalation_candidates.get_mut(c_idx)
                                        {
                                            c_mut.phase = "producing".into();
                                            c_mut.producer_task_id = Some(tid.clone());
                                        }
                                        let _ = st.delegation_store.bind_graph_step_task(
                                            &tid,
                                            &graph.graph_id,
                                            &step_id,
                                            suppress,
                                        );
                                        dirty = true;
                                        continue;
                                    }
                                    if let Err(reason) = check_graph_budget(&graph, true, now) {
                                        st.graph_launching_steps.remove(&launch_key);
                                        if let Some(cs_mut) =
                                            graph.steps[idx].convergence_state.as_mut()
                                            && let Some(c_mut) =
                                                cs_mut.escalation_candidates.get_mut(c_idx)
                                        {
                                            c_mut.phase = "cancelled".into();
                                            c_mut.reason =
                                                Some(format!("budget_exhausted:{reason}"));
                                        }
                                        let all_done = graph.steps[idx]
                                            .convergence_state
                                            .as_ref()
                                            .is_some_and(|s| {
                                                s.escalation_candidates
                                                    .iter()
                                                    .all(|c| candidate_is_terminal(&c.phase))
                                            });
                                        if all_done {
                                            fail_step_budget_exhausted(
                                                &mut graph, idx, reason, now,
                                            );
                                        }
                                        dirty = true;
                                        continue;
                                    }
                                    consume_graph_budget(&mut graph, true);
                                    let mut cand_del = graph.steps[idx].delegation.clone();
                                    if let Some(esc) = conv.escalation.as_ref() {
                                        if let Some(eng) = esc.engine.as_ref() {
                                            cand_del.engine = Some(eng.clone());
                                            if esc.model.is_none() {
                                                cand_del.model = None;
                                            }
                                        }
                                        if let Some(model) = esc.model.as_ref() {
                                            cand_del.model = Some(model.clone());
                                        }
                                        if let Some(effort) = esc.effort.as_ref() {
                                            cand_del.effort = Some(effort.clone());
                                        }
                                        if let Some(machine_id) = esc.machine_id.as_ref() {
                                            cand_del.machine_id = Some(machine_id.clone());
                                        }
                                    }
                                    if cid > 0 {
                                        let excluded: Vec<&str> =
                                            used_families.iter().map(String::as_str).collect();
                                        if let Some(diverse) = super::native_delegation::pick_diverse_healthy_engine_for_machine_pub(
                                            &st,
                                            &excluded,
                                            cand_del.machine_id.as_deref(),
                                        ) {
                                            cand_del.engine = Some(diverse.clone());
                                            cand_del.model = None;
                                            cand_del.effort = None;
                                            used_families.push(diverse);
                                        }
                                    } else if let Some(fam) = cand_del
                                        .engine
                                        .as_deref()
                                        .map(super::native_delegation::normalize_engine_family)
                                        .filter(|f| !f.is_empty())
                                        && !used_families.iter().any(|u| u == fam)
                                    {
                                        used_families.push(fam.to_string());
                                    }
                                    // Garantir des worktrees isolés sans collision de branche entre candidats.
                                    match &mut cand_del.workspace {
                                        Some(WorkspaceRequest::Worktree { branch, .. }) => {
                                            *branch = None;
                                        }
                                        None if cand_del.expected_base_commit.is_some()
                                            && cand_del.posture
                                                != Some(SpawnPosture::Discovery) =>
                                        {
                                            cand_del.workspace = Some(WorkspaceRequest::Worktree {
                                                base_ref: cs.last_producer_commit.clone().or_else(
                                                    || cand_del.expected_base_commit.clone(),
                                                ),
                                                branch: None,
                                            });
                                        }
                                        _ => {}
                                    }
                                    apply_commit_to_delegation(
                                        &mut cand_del,
                                        cs.last_producer_commit.as_deref(),
                                    );
                                    let producer_source =
                                        resolve_convergence_producer_commit_source(
                                            &st.delegation_store,
                                            &graph.owner,
                                            &graph.steps[idx].delegation,
                                            graph.steps[idx].origin_base_commit.as_deref(),
                                            &cs,
                                            None,
                                            &mut cand_del,
                                        )
                                        .or_else(|| {
                                            resolve_joined_commit_source_for_step(
                                                &graph.steps,
                                                &st.delegation_store,
                                                &graph.owner,
                                                &graph.steps[idx],
                                                graph.steps[idx].origin_base_commit.as_deref(),
                                                cs.last_producer_commit.as_deref(),
                                                &mut cand_del,
                                            )
                                        });
                                    cand_del.request_id = convergence_step_request_id(
                                        &graph.request_id,
                                        &step_id,
                                        1,
                                        cs.current_iteration,
                                        &format!("cand{cid}-prod"),
                                    );
                                    let mut cand_task = build_producer_revision_task(
                                        &step_id,
                                        1,
                                        cs.current_iteration,
                                        cs.max_iterations,
                                        &last_reason,
                                        &last_points,
                                        &graph.steps[idx].delegation.task,
                                        true,
                                        from_gate,
                                    );
                                    cand_task.push_str(&format!(
                                        "\nCandidat parallèle Best-of-N #{}/{total_cands} : explore une approche propre et autonome.\n",
                                        cid.saturating_add(1)
                                    ));
                                    cand_del.task = cand_task;
                                    if let Some(cs_mut) =
                                        graph.steps[idx].convergence_state.as_mut()
                                        && let Some(c_mut) =
                                            cs_mut.escalation_candidates.get_mut(c_idx)
                                    {
                                        c_mut.phase = "launching_produce".into();
                                        c_mut.engine = cand_del.engine.clone();
                                        c_mut.model = cand_del.model.clone();
                                    }
                                    dirty = true;
                                    launches.push(GraphLaunchJob::EscalationCandidateProduce {
                                        graph: graph.clone(),
                                        idx,
                                        candidate_id: cid,
                                        delegation: cand_del,
                                        producer_source,
                                    });
                                }
                                "pending_gate" => {
                                    let Some(gate) = conv.gate.clone() else {
                                        if let Some(cs_mut) =
                                            graph.steps[idx].convergence_state.as_mut()
                                            && let Some(c_mut) =
                                                cs_mut.escalation_candidates.get_mut(c_idx)
                                        {
                                            c_mut.phase = "pending_verify".into();
                                        }
                                        dirty = true;
                                        continue;
                                    };
                                    let launch_key = format!(
                                        "{}:{}:esc_cand:{}:gate",
                                        graph.graph_id, step_id, cid
                                    );
                                    if !st.graph_launching_steps.insert(launch_key.clone()) {
                                        continue;
                                    }
                                    let (Some(ptid), Some(commit)) = (
                                        cand.producer_task_id.clone(),
                                        cand.producer_commit.clone(),
                                    ) else {
                                        st.graph_launching_steps.remove(&launch_key);
                                        apply_escalation_candidate_gate(
                                            &mut graph.steps[idx],
                                            cid,
                                            crate::deterministic_gate::GateExecOutput {
                                                passed: false,
                                                exit_code: None,
                                                timed_out: false,
                                                duration_ms: 0,
                                                output_excerpt: String::new(),
                                                unavailable_reason: Some(
                                                    "tâche ou commit candidat absent pour la porte déterministe"
                                                        .into(),
                                                ),
                                            },
                                            now,
                                        );
                                        dirty = true;
                                        continue;
                                    };
                                    if let Some(cs_mut) =
                                        graph.steps[idx].convergence_state.as_mut()
                                        && let Some(c_mut) =
                                            cs_mut.escalation_candidates.get_mut(c_idx)
                                    {
                                        c_mut.phase = "launching_gate".into();
                                    }
                                    dirty = true;
                                    launches.push(GraphLaunchJob::EscalationCandidateGate {
                                        graph: graph.clone(),
                                        idx,
                                        candidate_id: cid,
                                        producer_task_id: ptid,
                                        expected_commit: commit,
                                        gate,
                                    });
                                }
                                "pending_verify" => {
                                    let launch_key = format!(
                                        "{}:{}:esc_cand:{}:verify",
                                        graph.graph_id, step_id, cid
                                    );
                                    if !st.graph_launching_steps.insert(launch_key.clone()) {
                                        continue;
                                    }
                                    let mut verify_del = conv.verify.clone();
                                    let verify_is_frontier =
                                        step_is_frontier_launch(None, 0, &verify_del);
                                    if let Err(reason) =
                                        check_graph_budget(&graph, verify_is_frontier, now)
                                    {
                                        st.graph_launching_steps.remove(&launch_key);
                                        if let Some(cs_mut) =
                                            graph.steps[idx].convergence_state.as_mut()
                                            && let Some(c_mut) =
                                                cs_mut.escalation_candidates.get_mut(c_idx)
                                        {
                                            c_mut.phase = "cancelled".into();
                                            c_mut.reason =
                                                Some(format!("budget_exhausted:{reason}"));
                                        }
                                        let all_done = graph.steps[idx]
                                            .convergence_state
                                            .as_ref()
                                            .is_some_and(|s| {
                                                s.escalation_candidates
                                                    .iter()
                                                    .all(|c| candidate_is_terminal(&c.phase))
                                            });
                                        if all_done {
                                            fail_step_budget_exhausted(
                                                &mut graph, idx, reason, now,
                                            );
                                        }
                                        dirty = true;
                                        continue;
                                    }
                                    let cand_verify_req_id = convergence_step_request_id(
                                        &graph.request_id,
                                        &step_id,
                                        1,
                                        cs.current_iteration,
                                        &format!("cand{cid}-ver"),
                                    );
                                    if let Ok(Some(tid)) =
                                        st.delegation_store.find_task_id_by_owner_and_request_id(
                                            &graph.owner,
                                            &cand_verify_req_id,
                                        )
                                    {
                                        st.graph_launching_steps.remove(&launch_key);
                                        let suppress = graph.notify_policy
                                            == GraphNotifyPolicy::OnGraphDoneOrFailure;
                                        if let Some(cs_mut) =
                                            graph.steps[idx].convergence_state.as_mut()
                                            && let Some(c_mut) =
                                                cs_mut.escalation_candidates.get_mut(c_idx)
                                        {
                                            c_mut.phase = "verifying".into();
                                            c_mut.verifier_task_id = Some(tid.clone());
                                        }
                                        let _ = st.delegation_store.bind_graph_step_task(
                                            &tid,
                                            &graph.graph_id,
                                            &step_id,
                                            suppress,
                                        );
                                        dirty = true;
                                        continue;
                                    }
                                    consume_graph_budget(&mut graph, verify_is_frontier);
                                    verify_del.request_id = cand_verify_req_id;
                                    prepare_convergence_verify_delegation(
                                        &graph.steps[idx].delegation,
                                        graph.steps[idx].origin_base_commit.as_deref(),
                                        cand.producer_commit.as_deref(),
                                        &mut verify_del,
                                    );
                                    let producer_source =
                                        resolve_graph_producer_commit_source_with_origin(
                                            &st.delegation_store,
                                            &graph.owner,
                                            &graph.steps[idx].delegation,
                                            graph.steps[idx].origin_base_commit.as_deref(),
                                            cand.producer_task_id.as_deref(),
                                            cand.producer_commit.as_deref(),
                                            &mut verify_del,
                                        );
                                    let mut auto_orthogonal = false;
                                    if conv.different_provider {
                                        let prod_task =
                                            cand.producer_task_id.as_deref().and_then(|ptid| {
                                                st.delegation_store.get(ptid).ok().flatten()
                                            });
                                        let prod_fam = prod_task
                                            .as_ref()
                                            .map(|t| {
                                                super::native_delegation::effective_engine_family(
                                                    Some(&t.definition.command),
                                                    task_effective_model(t),
                                                )
                                            })
                                            .filter(|f| !f.is_empty())
                                            .unwrap_or_else(|| {
                                                super::native_delegation::effective_engine_family(
                                                    cand.engine.as_deref(),
                                                    cand.model.as_deref(),
                                                )
                                            });
                                        let verify_fam =
                                            super::native_delegation::effective_engine_family(
                                                verify_del.engine.as_deref(),
                                                verify_del.model.as_deref(),
                                            );
                                        if !prod_fam.is_empty()
                                            && (verify_fam.is_empty() || verify_fam == prod_fam)
                                            && let Some(pick) =
                                                super::native_delegation::pick_orthogonal_engine_pick_for_machine_pub(
                                                    &st,
                                                    Some(prod_fam),
                                                    verify_del.machine_id.as_deref(),
                                                )
                                        {
                                            verify_del.engine = Some(pick.engine);
                                            verify_del.model = pick.model;
                                            verify_del.effort = None;
                                            auto_orthogonal = true;
                                        }
                                    }
                                    verify_del.task = build_candidate_verifier_task(
                                        &graph.steps[idx],
                                        &verify_del,
                                        &cand,
                                        total_cands,
                                    );
                                    if let Some(cs_mut) =
                                        graph.steps[idx].convergence_state.as_mut()
                                        && let Some(c_mut) =
                                            cs_mut.escalation_candidates.get_mut(c_idx)
                                    {
                                        c_mut.phase = "launching_verify".into();
                                    }
                                    dirty = true;
                                    launches.push(GraphLaunchJob::EscalationCandidateVerify {
                                        graph: graph.clone(),
                                        idx,
                                        candidate_id: cid,
                                        delegation: verify_del,
                                        producer_source,
                                        auto_orthogonal,
                                    });
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }

            // Train d'intégration Git automatique éventuel (`on_approve_land`, Spec 326, hors verrou DaemonState).
            let land_key = format!("{}:on_approve_land", graph.graph_id);
            let mut land_pending = st.graph_launching_steps.contains(&land_key);
            if !land_pending
                && let Some(prepared) =
                    prepare_graph_land_train_inputs(&st.delegation_store, &st.registry, &graph)
            {
                if let Some(error) = &prepared.input_error {
                    graph.land_receipt = Some(json!({
                        "status": "skipped_incomplete_map",
                        "error": error,
                        "recorded_at": now,
                    }));
                    dirty = true;
                } else if prepared.repo_cwd_opt.is_none() {
                    graph.land_receipt = Some(json!({
                        "status": "skipped_remote_or_missing_cwd",
                        "recorded_at": now,
                    }));
                    dirty = true;
                } else if st.graph_launching_steps.insert(land_key.clone()) {
                    land_pending = true;
                    launches.push(GraphLaunchJob::GraphLand {
                        graph_id: graph.graph_id.clone(),
                        launch_key: land_key,
                        prepared,
                    });
                }
            }

            // Passation automatique éventuelle vers un spécialiste persistant en fin de graphe.
            if graph.state != "running"
                && !land_pending
                && graph.on_complete_handoff.is_some()
                && graph.handoff_receipt.is_none()
                && maybe_dispatch_graph_handoff(&mut st, &mut graph, now, &mut controls)
            {
                dirty = true;
            }

            // Envoi unique consolidé au parent dès que le graphe atteint un état terminal.
            if graph.state != "running"
                && !land_pending
                && !graph.notice_sent
                && maybe_send_graph_terminal_notice(&mut st, &mut graph, &mut controls)
            {
                dirty = true;
            }

            if dirty {
                graph.updated_at = now;
                persist_graph_with_pending_metrics(&st, &mut graph, now);
            }
            if crate::kairn_bridge::is_kairn_configured() {
                presence_events.extend(build_graph_presence_events(&graph, now));
            }
        }
        st.delegation_store
            .graph_cycle_at
            .set(Some(unix_timestamp()));
        drop(st);
        log::debug!(
            "Suivi de {} graphes : attente du verrou {:?}, lecture {:?}, durée sous verrou {:?}",
            count,
            locked.duration_since(waiting),
            loaded,
            locked.elapsed()
        );
    }

    for ev in presence_events {
        crate::kairn_bridge::emit_presence(ev);
    }

    if !controls.is_empty() {
        let _ = execute_controls(controls);
    }

    for (graph, task_id) in cancellations {
        let _ = cancel_task_for_graph(&graph, &task_id, state);
    }

    for job in launches {
        dispatch_graph_job(state, job);
    }
}

// Les exécutions démarrent après libération du verrou de planification.
fn dispatch_graph_job(state: &Arc<Mutex<DaemonState>>, job: GraphLaunchJob) {
    let state_bg = Arc::clone(state);
    match job {
        GraphLaunchJob::StepGitJoin {
            graph_id,
            step_id,
            launch_key,
            repo_cwd,
            upstream_commits,
            root_origin,
            remote_sources,
            local_machine,
            requested_project,
        } => {
            spawn_graph_launch_thread(
                state,
                launch_key.clone(),
                format!("bridget-graph-join-{}", &step_id),
                move || {
                    let merged_count = upstream_commits.len();
                    let repo_cwd = super::graph_git_train::resolve_join_repo(&repo_cwd);
                    // Les éléments d'un map distant laissent leurs commits sur leur worker.
                    let fetch_failures = super::graph_git_train::fetch_missing_remote_commits(
                        &repo_cwd,
                        &local_machine,
                        &remote_sources,
                    );
                    let join_res = super::graph_git_train::execute_git_join(
                        &repo_cwd,
                        &graph_id,
                        &step_id,
                        &upstream_commits,
                    )
                    .map(|joined_sha| {
                        let registry = state_bg.lock().recover_poison().registry.clone();
                        let project_id = joined_project_at(
                            &registry,
                            &local_machine,
                            &repo_cwd,
                            requested_project.as_deref(),
                        );
                        (
                            joined_sha,
                            NativeGraphJoinedPlacement {
                                machine_id: local_machine,
                                project_id,
                            },
                        )
                    })
                    .map_err(|err| {
                        if fetch_failures.is_empty() {
                            err
                        } else {
                            format!("{err} Rapatriement : {}.", fetch_failures.join(" ; "))
                        }
                    });
                    let mut st = state_bg.lock().recover_poison();
                    st.graph_launching_steps.remove(&launch_key);
                    if let Ok(Some(mut current)) = st.delegation_store.get_graph(&graph_id)
                        && current.state == "running"
                        && let Some(pos) = current.steps.iter().position(|s| s.step_id == step_id)
                        && current.steps[pos].state == "waiting_dependencies"
                        && current.steps[pos].joined_commit.is_none()
                    {
                        let now = unix_timestamp();
                        match join_res {
                            Ok((joined_sha, placement)) => {
                                current.steps[pos].origin_base_commit = root_origin;
                                current.steps[pos].joined_commit = Some(joined_sha.clone());
                                current.steps[pos].joined_placement = Some(placement);
                                apply_commit_to_delegation(
                                    &mut current.steps[pos].delegation,
                                    Some(&joined_sha),
                                );
                                if current.steps[pos].git_join_only {
                                    current.steps[pos].started_at = Some(now);
                                    current.steps[pos].factual_summary = Some(json!({
                                        "git": {
                                            "head_commit": joined_sha,
                                            "report_status": "ready",
                                        },
                                        "git_join": {
                                            "merged_commits_count": merged_count,
                                        }
                                    }));
                                    current.steps[pos].result_excerpt = Some(format!(
                                        "Fusion Git deterministe (0 jeton) de {merged_count} branche{} -> {joined_sha}",
                                        if merged_count > 1 { "s" } else { "" }
                                    ));
                                    let has_gate = current.steps[pos]
                                        .convergence
                                        .as_ref()
                                        .is_some_and(|c| c.gate.is_some());
                                    if let Some(cs_mut) =
                                        current.steps[pos].convergence_state.as_mut()
                                    {
                                        if cs_mut.current_iteration == 0 {
                                            cs_mut.current_iteration = 1;
                                        }
                                        cs_mut.last_producer_commit = Some(joined_sha.clone());
                                        cs_mut.seen_commits.push(joined_sha.clone());
                                        if cs_mut.iterations.is_empty() {
                                            cs_mut.iterations.push(
                                                NativeGraphConvergenceIteration {
                                                    iteration: cs_mut.current_iteration,
                                                    tier: cs_mut.escalation_tier,
                                                    producer_task_id: None,
                                                    producer_round: 0,
                                                    producer_commit: Some(joined_sha),
                                                    producer_engine: Some("git_join".into()),
                                                    producer_model: Some("0-token".into()),
                                                    gate_passed: None,
                                                    gate_exit_code: None,
                                                    gate_timed_out: false,
                                                    gate_duration_ms: None,
                                                    gate_output_excerpt: None,
                                                    verifier_task_id: None,
                                                    verifier_engine: None,
                                                    verifier_model: None,
                                                    verifier_orthogonal: None,
                                                    verdict: None,
                                                    reason: None,
                                                    blocking_points: Vec::new(),
                                                    blocking_fingerprint: None,
                                                    started_at: Some(now),
                                                    finished_at: None,
                                                },
                                            );
                                        }
                                        cs_mut.phase = if has_gate {
                                            "pending_gate".into()
                                        } else {
                                            "pending_verify".into()
                                        };
                                        current.steps[pos].state = "running".into();
                                    } else {
                                        current.steps[pos].state = "completed".into();
                                        current.steps[pos].finished_at = Some(now);
                                        let _ = propagate_graph_state(&mut current, now);
                                    }
                                }
                            }
                            Err(err_msg) => {
                                current.steps[pos].state = "failed".into();
                                current.steps[pos].error = Some(err_msg);
                                current.steps[pos].started_at.get_or_insert(now);
                                current.steps[pos].finished_at = Some(now);
                                let _ = propagate_graph_state(&mut current, now);
                            }
                        }
                        current.updated_at = now;
                        persist_graph_with_pending_metrics(&st, &mut current, now);
                    }
                },
            );
        }
        GraphLaunchJob::PreVerifyGuards {
            graph_id,
            step_id,
            launch_key,
            input,
        } => {
            spawn_graph_launch_thread(
                state,
                launch_key.clone(),
                format!("bridget-graph-guards-{}", &step_id),
                move || {
                    let report = if let Some(path) = &input.wt_path {
                        crate::pre_verify_guards::evaluate_pre_verify_guards(
                            path,
                            input.base_ref.as_deref(),
                            &input.commit_sha,
                            &input.guards_cfg,
                            &input.owned_paths,
                        )
                    } else {
                        crate::pre_verify_guards::PreVerifyGuardReport {
                                passed: true,
                                duration_ms: 0,
                                violations: Vec::new(),
                                infra_warning: Some("Contrôles locaux non vérifiés. Le dossier de production est distant ou indisponible. Vérifie le périmètre sur le diff attesté avant de conclure.".into()),
                            }
                    };
                    let mut st = state_bg.lock().recover_poison();
                    st.graph_launching_steps.remove(&launch_key);
                    if let Ok(Some(mut current)) = st.delegation_store.get_graph(&graph_id)
                        && let Some(pos) = current.steps.iter().position(|s| s.step_id == step_id)
                        && current.steps[pos].state == "running"
                        && current.steps[pos]
                            .convergence_state
                            .as_ref()
                            .is_some_and(|cs| cs.phase == "launching_guards")
                    {
                        let now = unix_timestamp();
                        if let Some(ref warn_msg) = report.infra_warning {
                            if let Some(obj) = current.steps[pos]
                                .factual_summary
                                .as_mut()
                                .and_then(Value::as_object_mut)
                            {
                                obj.insert("pre_verify_guards_warning".into(), json!(warn_msg));
                            } else {
                                current.steps[pos].factual_summary =
                                    Some(json!({ "pre_verify_guards_warning": warn_msg }));
                            }
                        }
                        if report.passed {
                            let has_gate = current.steps[pos]
                                .convergence
                                .as_ref()
                                .is_some_and(|c| c.gate.is_some());
                            if let Some(cs_mut) = current.steps[pos].convergence_state.as_mut() {
                                cs_mut.phase = if has_gate {
                                    "pending_gate".into()
                                } else {
                                    "pending_verify".into()
                                };
                            }
                        } else {
                            apply_gate_result(
                                &mut current.steps[pos],
                                crate::deterministic_gate::GateExecOutput {
                                    passed: false,
                                    exit_code: Some(1),
                                    timed_out: false,
                                    duration_ms: report.duration_ms,
                                    output_excerpt: report.format_feedback_for_producer(),
                                    unavailable_reason: None,
                                },
                                now,
                            );
                        }
                        let _ = propagate_graph_state(&mut current, now);
                        current.updated_at = now;
                        persist_graph_with_pending_metrics(&st, &mut current, now);
                    }
                },
            );
        }
        GraphLaunchJob::StepStart {
            graph: graph_snapshot,
            idx,
            delegation,
            producer_source,
        } => {
            let graph_id = graph_snapshot.graph_id.clone();
            let step_id = graph_snapshot.steps[idx].step_id.clone();
            let suppress = graph_snapshot.notify_policy == GraphNotifyPolicy::OnGraphDoneOrFailure;
            let launch_key = format!("{graph_id}:{step_id}:start:1");
            spawn_graph_launch_thread(
                state,
                launch_key.clone(),
                format!("bridget-graph-{}", &step_id),
                move || {
                    let response = match prepare_exec_conn(&graph_snapshot, &step_id, &state_bg) {
                        Ok((exec_conn, guard)) => {
                            admit_graph_delegation_with_retry(
                                &exec_conn,
                                delegation,
                                guard.new_launch_permissions(&graph_snapshot),
                                None,
                                None,
                                &state_bg,
                                None,
                                producer_source.as_ref(),
                                false,
                            )
                            .0
                        }
                        Err(code) => DaemonToWrapper::NativeDelegationResult {
                            result: graph_failure(
                                &code,
                                "Contexte parent révoqué ou indisponible.",
                            ),
                        },
                    };

                    let mut st = state_bg.lock().recover_poison();
                    st.graph_launching_steps.remove(&launch_key);
                    if let Ok(Some(mut current)) = st.delegation_store.get_graph(&graph_id)
                        && let Some(pos) = current.steps.iter().position(|s| s.step_id == step_id)
                        && current.steps[pos].state == "launching"
                    {
                        let now = unix_timestamp();
                        apply_admission_response_locked(
                            &mut current,
                            pos,
                            &step_id,
                            response,
                            suppress,
                            &st,
                            now,
                        );
                        let _ = propagate_graph_state(&mut current, now);
                        current.updated_at = now;
                        persist_graph_with_pending_metrics(&st, &mut current, now);
                    } else if let DaemonToWrapper::NativeDelegationResult { result } = response
                        && result["status"] != "refused"
                        && let Some(orphan_tid) = result["task_id"].as_str().map(str::to_owned)
                    {
                        // Étape ou graphe annulé pendant l'admission : éviter toute tâche orpheline.
                        drop(st);
                        let _ = cancel_task_for_graph(&graph_snapshot, &orphan_tid, &state_bg);
                    }
                },
            );
        }
        GraphLaunchJob::ConvergenceGate {
            graph: graph_snapshot,
            idx,
            tier,
            iteration,
            producer_task_id,
            joined_repo_cwd,
            expected_commit,
            gate,
        } => {
            let graph_id = graph_snapshot.graph_id.clone();
            let step_id = graph_snapshot.steps[idx].step_id.clone();
            let launch_key = format!("{graph_id}:{step_id}:gate:t{tier}:i{iteration}");
            spawn_graph_launch_thread(
                state,
                launch_key.clone(),
                format!("bridget-graph-gate-{}", &step_id),
                move || {
                    let gate_res = if let Some(ref ptid) = producer_task_id {
                        super::native_delegation::run_deterministic_gate_for_task_pub(
                            &state_bg,
                            ptid,
                            &expected_commit,
                            &gate.argv,
                            gate.timeout_secs,
                        )
                    } else if let Some(ref repo_cwd) = joined_repo_cwd {
                        super::graph_git_train::execute_gate_on_joined_commit(
                            repo_cwd,
                            &graph_id,
                            &step_id,
                            &expected_commit,
                            &gate.argv,
                            gate.timeout_secs,
                        )
                    } else {
                        crate::deterministic_gate::GateExecOutput {
                                passed: false,
                                exit_code: None,
                                timed_out: false,
                                duration_ms: 0,
                                output_excerpt: String::new(),
                                unavailable_reason: Some(
                                    "tâche productrice ou dépôt git_join absent pour la porte déterministe"
                                        .into(),
                                ),
                            }
                    };
                    let mut st = state_bg.lock().recover_poison();
                    st.graph_launching_steps.remove(&launch_key);
                    if let Ok(Some(mut current)) = st.delegation_store.get_graph(&graph_id)
                        && let Some(pos) = current.steps.iter().position(|s| s.step_id == step_id)
                        && current.steps[pos].state == "running"
                        && current.steps[pos]
                            .convergence_state
                            .as_ref()
                            .is_some_and(|cs| cs.phase == "launching_gate")
                    {
                        let now = unix_timestamp();
                        apply_gate_result(&mut current.steps[pos], gate_res, now);
                        let _ = propagate_graph_state(&mut current, now);
                        current.updated_at = now;
                        persist_graph_with_pending_metrics(&st, &mut current, now);
                    }
                },
            );
        }
        GraphLaunchJob::ConvergenceVerify {
            graph: graph_snapshot,
            idx,
            tier,
            iteration,
            launch_key,
            mut delegation,
            producer_source,
            auto_orthogonal,
        } => {
            let graph_id = graph_snapshot.graph_id.clone();
            let step_id = graph_snapshot.steps[idx].step_id.clone();
            let verify_req_id = delegation.request_id.clone();
            let suppress = graph_snapshot.notify_policy == GraphNotifyPolicy::OnGraphDoneOrFailure;
            spawn_graph_launch_thread(
                state,
                launch_key.clone(),
                format!("bridget-graph-verify-{}", &step_id),
                move || {
                    let step_snap = &graph_snapshot.steps[idx];
                    let prod_tid = step_snap
                        .convergence_state
                        .as_ref()
                        .and_then(|cs| cs.producer_task_id.as_deref());
                    let head_sha = step_snap
                        .convergence_state
                        .as_ref()
                        .and_then(|cs| cs.last_producer_commit.as_deref());
                    let gate_summary = step_snap
                        .convergence_state
                        .as_ref()
                        .and_then(|cs| cs.iterations.last())
                        .and_then(|it| {
                            let passed = it.gate_passed?;
                            let code = it.gate_exit_code.unwrap_or(0);
                            let cmd = step_snap
                                .convergence
                                .as_ref()
                                .and_then(|c| c.gate.as_ref())
                                .map(|g| g.argv.join(" "))
                                .unwrap_or_default();
                            let tag = if passed { "PASS" } else { "FAIL" };
                            Some(format!("{tag} (exit={code}) — `{cmd}`"))
                        });
                    enrich_verifier_delegation_with_git_diff(
                        &state_bg,
                        step_snap,
                        prod_tid,
                        head_sha,
                        gate_summary,
                        &mut delegation,
                    );
                    let aligned_verify_machine = delegation.machine_id.clone();
                    let exec_tag = format!("{step_id}-verify-t{tier}-i{iteration}");
                    let (response, used_orth_fallback) =
                        match prepare_exec_conn(&graph_snapshot, &exec_tag, &state_bg) {
                            Ok((exec_conn, guard)) => admit_graph_delegation_with_retry(
                                &exec_conn,
                                delegation,
                                guard.new_launch_permissions(&graph_snapshot),
                                None,
                                None,
                                &state_bg,
                                None,
                                producer_source.as_ref(),
                                auto_orthogonal,
                            ),
                            Err(code) => (
                                DaemonToWrapper::NativeDelegationResult {
                                    result: graph_failure(
                                        &code,
                                        "Contexte parent révoqué ou indisponible.",
                                    ),
                                },
                                false,
                            ),
                        };

                    let mut st = state_bg.lock().recover_poison();
                    st.graph_launching_steps.remove(&launch_key);
                    if let Ok(Some(mut current)) = st.delegation_store.get_graph(&graph_id)
                        && let Some(pos) = current.steps.iter().position(|s| s.step_id == step_id)
                        && current.steps[pos].state == "running"
                        && current.steps[pos]
                            .convergence_state
                            .as_ref()
                            .is_some_and(|cs| cs.phase == "launching_verify")
                    {
                        let now = unix_timestamp();
                        match response {
                            DaemonToWrapper::NativeDelegationResult { result }
                                if result["status"] != "refused"
                                    && result["task_id"].as_str().is_some() =>
                            {
                                let task_id = result["task_id"].as_str().unwrap().to_string();
                                current.steps[pos].task_id = Some(task_id.clone());
                                if let Some(cs) = current.steps[pos].convergence_state.as_mut() {
                                    cs.phase = "verifying".into();
                                    cs.verifier_task_id = Some(task_id.clone());
                                    if let Some(iter_rec) = cs.iterations.last_mut() {
                                        iter_rec.verifier_task_id = Some(task_id.clone());
                                        if used_orth_fallback {
                                            iter_rec.verifier_orthogonal = Some(false);
                                        }
                                    }
                                }
                                let _ = st
                                    .delegation_store
                                    .bind_graph_step_task(&task_id, &graph_id, &step_id, suppress);
                            }
                            DaemonToWrapper::NativeDelegationResult { result } => {
                                let code = result["code"]
                                    .as_str()
                                    .or_else(|| result["error"].as_str())
                                    .unwrap_or("verifier_admission_refused");
                                // Filet de sécurité : si une course ou un redémarrage a déjà créé la
                                // tâche pour `(owner, verify_req_id)`, l'adopter au lieu de tuer le graphe.
                                if code == "envelope_mismatch"
                                    && let Ok(Some(task_id)) =
                                        st.delegation_store.find_task_id_by_owner_and_request_id(
                                            &current.owner,
                                            &verify_req_id,
                                        )
                                {
                                    current.steps[pos].task_id = Some(task_id.clone());
                                    if let Some(cs) = current.steps[pos].convergence_state.as_mut()
                                    {
                                        cs.phase = "verifying".into();
                                        cs.verifier_task_id = Some(task_id.clone());
                                        cs.verifier_retry_after = None;
                                        if let Some(iter_rec) = cs.iterations.last_mut() {
                                            iter_rec.verifier_task_id = Some(task_id.clone());
                                        }
                                    }
                                    let _ = st.delegation_store.bind_graph_step_task(
                                        &task_id, &graph_id, &step_id, suppress,
                                    );
                                } else if current.steps[pos]
                                    .convergence_state
                                    .as_ref()
                                    .is_some_and(|cs| cs.pre_verify_active)
                                {
                                    // Fail-open à l'admission du pré-vérificateur rapide :
                                    // ne jamais jeter le commit du producteur, passer la main
                                    // au vérificateur principal.
                                    if let Some(cs) = current.steps[pos].convergence_state.as_mut()
                                    {
                                        cs.pre_verify_active = false;
                                        cs.pre_verify_completed_iteration = cs.current_iteration;
                                        cs.verifier_task_id = None;
                                        cs.verifier_start_retries = 0;
                                        cs.verifier_retry_after = None;
                                        cs.phase = "pending_verify".into();
                                    }
                                } else if current.steps[pos].convergence_state.as_ref().is_some_and(
                                    |cs| {
                                        start_wait_attempt(
                                            code,
                                            false,
                                            cs.verifier_capacity_waits,
                                            0,
                                        )
                                        .is_some()
                                    },
                                ) {
                                    // Plafond de missions actives : le travail produit est
                                    // conservé, le vérificateur attend une place libre.
                                    if current.steps[pos]
                                        .convergence_state
                                        .as_ref()
                                        .is_some_and(|cs| cs.verifier_capacity_waits == 0)
                                    {
                                        notify_capacity_wait(
                                            &st,
                                            &current.owner,
                                            &current.graph_id,
                                            &step_id,
                                            "vérification de l'étape",
                                            now,
                                        );
                                    }
                                    if let Some(cs) = current.steps[pos].convergence_state.as_mut()
                                    {
                                        cs.verifier_retry_after = Some(now.saturating_add(
                                            verifier_capacity_wait_secs(cs.verifier_capacity_waits),
                                        ));
                                        cs.verifier_capacity_waits =
                                            cs.verifier_capacity_waits.saturating_add(1);
                                        cs.verifier_task_id = None;
                                        cs.phase = "pending_verify".into();
                                    }
                                } else if (is_orthogonal_fallback_refusal(code)
                                    || matches!(
                                        code,
                                        "worker_unavailable"
                                            | "origin_worker_unavailable"
                                            | "origin_binding_unavailable"
                                            | "origin_proof_unavailable"
                                            | "origin_proof_busy"
                                            | "permission_attestation_unavailable"
                                    )
                                    || (code.starts_with("remote_start_failed")
                                        && !super::native_delegation::workspace_trust_failure(
                                            code,
                                        )))
                                    && current.steps[pos].convergence_state.as_ref().is_some_and(
                                        |cs| cs.verifier_start_retries < MAX_VERIFIER_START_RETRIES,
                                    )
                                {
                                    let verifier_unpinned =
                                        current.steps[pos].convergence.as_ref().is_some_and(|c| {
                                            c.verify.engine.is_none() && c.verify.model.is_none()
                                        });
                                    if let Some(cs) = current.steps[pos].convergence_state.as_mut()
                                    {
                                        if verifier_unpinned && is_orthogonal_fallback_refusal(code)
                                        {
                                            let failed_fam = cs
                                                    .iterations
                                                    .last()
                                                    .map(|it| {
                                                        super::native_delegation::effective_engine_family(
                                                            it.verifier_engine.as_deref(),
                                                            it.verifier_model.as_deref(),
                                                        )
                                                    })
                                                    .unwrap_or("");
                                            if !failed_fam.is_empty()
                                                && !cs
                                                    .verifier_exhausted_families
                                                    .iter()
                                                    .any(|f| f == failed_fam)
                                            {
                                                cs.verifier_exhausted_families
                                                    .push(failed_fam.to_string());
                                            }
                                        }
                                        cs.verifier_start_retries =
                                            cs.verifier_start_retries.saturating_add(1);
                                        cs.verifier_retry_after = Some(now.saturating_add(
                                            5 * i64::from(cs.verifier_start_retries),
                                        ));
                                        cs.verifier_task_id = None;
                                        cs.phase = "pending_verify".into();
                                    }
                                } else {
                                    let requested_verify_machine = current.steps[pos]
                                        .convergence
                                        .as_ref()
                                        .and_then(|c| c.verify.machine_id.clone());
                                    let hint = verify_admission_failure_hint(
                                        code,
                                        requested_verify_machine.as_deref(),
                                        aligned_verify_machine.as_deref(),
                                    );
                                    let hint = hint.as_str();
                                    current.steps[pos].state = "failed".into();
                                    current.steps[pos].error =
                                        Some(format_admission_refusal_error(
                                            Some("convergence_verify_failed"),
                                            &result,
                                            code,
                                            hint,
                                            768,
                                        ));
                                    current.steps[pos].error_detail =
                                        extract_admission_error_detail(&result);
                                    current.steps[pos].finished_at = Some(now);
                                    if let Some(cs) = current.steps[pos].convergence_state.as_mut()
                                    {
                                        cs.phase = "done".into();
                                        cs.outcome = Some("failed".into());
                                    }
                                }
                            }
                            other => {
                                current.steps[pos].state = "failed".into();
                                current.steps[pos].error = Some(
                                    format!("convergence_verify_unexpected:{other:?}")
                                        .chars()
                                        .take(256)
                                        .collect(),
                                );
                                current.steps[pos].finished_at = Some(now);
                                if let Some(cs) = current.steps[pos].convergence_state.as_mut() {
                                    cs.phase = "done".into();
                                    cs.outcome = Some("failed".into());
                                }
                            }
                        }
                        let _ = propagate_graph_state(&mut current, now);
                        current.updated_at = now;
                        persist_graph_with_pending_metrics(&st, &mut current, now);
                    } else if let DaemonToWrapper::NativeDelegationResult { result } = response
                        && result["status"] != "refused"
                        && let Some(orphan_tid) = result["task_id"].as_str().map(str::to_owned)
                    {
                        // Étape ou graphe annulé pendant l'admission : éviter toute tâche orpheline.
                        drop(st);
                        let _ = cancel_task_for_graph(&graph_snapshot, &orphan_tid, &state_bg);
                    }
                },
            );
        }
        GraphLaunchJob::ConvergenceNextProduce {
            graph: graph_snapshot,
            idx,
            tier,
            iteration,
            continue_task_id,
            continue_request_id,
            continue_task,
            fallback_delegation,
            producer_source,
        } => {
            let graph_id = graph_snapshot.graph_id.clone();
            let step_id = graph_snapshot.steps[idx].step_id.clone();
            let fallback_req_id = fallback_delegation.request_id.clone();
            let suppress = graph_snapshot.notify_policy == GraphNotifyPolicy::OnGraphDoneOrFailure;
            let launch_key = format!("{graph_id}:{step_id}:produce:t{tier}:i{iteration}");
            spawn_graph_launch_thread(
                state,
                launch_key.clone(),
                format!("bridget-graph-produce-{}", &step_id),
                move || {
                    let exec_tag = format!("{step_id}-produce-t{tier}-i{iteration}");
                    let mut continued: Option<(String, u32)> = None;
                    let mut fallback_response: Option<DaemonToWrapper> = None;

                    match prepare_exec_conn(&graph_snapshot, &exec_tag, &state_bg) {
                        Ok((exec_conn, guard)) => {
                            if let Some(ptid) = continue_task_id.as_deref() {
                                let cont_resp = continue_graph_task_with_retry(
                                    &exec_conn,
                                    ptid.to_string(),
                                    continue_request_id,
                                    continue_task,
                                    graph_snapshot.attested_permissions.clone(),
                                    &state_bg,
                                );
                                if let DaemonToWrapper::NativeDelegationResult { result } =
                                    cont_resp
                                    && result["status"] != "refused"
                                {
                                    let round = result["round"]
                                        .as_u64()
                                        .map(|r| r as u32)
                                        .unwrap_or(iteration as u32);
                                    continued = Some((ptid.to_string(), round));
                                }
                            }
                            if continued.is_none() {
                                let (resp, _) = admit_graph_delegation_with_retry(
                                    &exec_conn,
                                    fallback_delegation,
                                    guard.new_launch_permissions(&graph_snapshot),
                                    None,
                                    None,
                                    &state_bg,
                                    None,
                                    producer_source.as_ref(),
                                    false,
                                );
                                fallback_response = Some(resp);
                            }
                        }
                        Err(code) => {
                            fallback_response = Some(DaemonToWrapper::NativeDelegationResult {
                                result: graph_failure(
                                    &code,
                                    "Contexte parent révoqué ou indisponible.",
                                ),
                            });
                        }
                    }

                    let mut st = state_bg.lock().recover_poison();
                    st.graph_launching_steps.remove(&launch_key);
                    if let Ok(Some(mut current)) = st.delegation_store.get_graph(&graph_id)
                        && let Some(pos) = current.steps.iter().position(|s| s.step_id == step_id)
                        && current.steps[pos].state == "running"
                        && current.steps[pos]
                            .convergence_state
                            .as_ref()
                            .is_some_and(|cs| cs.phase == "launching_produce")
                    {
                        let now = unix_timestamp();
                        if let Some((ptid, expected_round)) = continued {
                            current.steps[pos].task_id = Some(ptid.clone());
                            let prod_engine = current.steps[pos].delegation.engine.clone();
                            let prod_model = current.steps[pos].delegation.model.clone();
                            if let Some(cs) = current.steps[pos].convergence_state.as_mut() {
                                cs.phase = "producing".into();
                                cs.producer_task_id = Some(ptid.clone());
                                cs.producer_expected_round = expected_round;
                                cs.verifier_task_id = None;
                                cs.iterations.push(NativeGraphConvergenceIteration {
                                    iteration,
                                    tier: cs.escalation_tier,
                                    producer_task_id: Some(ptid),
                                    producer_round: expected_round,
                                    producer_commit: None,
                                    producer_engine: prod_engine,
                                    producer_model: prod_model,
                                    gate_passed: None,
                                    gate_exit_code: None,
                                    gate_timed_out: false,
                                    gate_duration_ms: None,
                                    gate_output_excerpt: None,
                                    verifier_task_id: None,
                                    verifier_engine: None,
                                    verifier_model: None,
                                    verifier_orthogonal: None,
                                    verdict: None,
                                    reason: None,
                                    blocking_points: Vec::new(),
                                    blocking_fingerprint: None,
                                    started_at: Some(now),
                                    finished_at: None,
                                });
                            }
                        } else if let Some(response) = fallback_response {
                            match response {
                                DaemonToWrapper::NativeDelegationResult { result }
                                    if result["status"] != "refused"
                                        && result["task_id"].as_str().is_some() =>
                                {
                                    let new_tid = result["task_id"].as_str().unwrap().to_string();
                                    adopt_convergence_next_produce_task_locked(
                                        &mut current,
                                        pos,
                                        &step_id,
                                        tier,
                                        iteration,
                                        &new_tid,
                                        suppress,
                                        &st,
                                        now,
                                    );
                                }
                                DaemonToWrapper::NativeDelegationResult { mut result } => {
                                    let explicit_effort = current.steps[pos]
                                        .convergence
                                        .as_ref()
                                        .and_then(|c| c.escalation.as_ref())
                                        .is_some_and(|e| e.effort.is_some());
                                    explain_escalation_effort(&mut result, tier, explicit_effort);
                                    let code = result["code"]
                                        .as_str()
                                        .or_else(|| result["error"].as_str())
                                        .unwrap_or("producer_relaunch_refused");
                                    if code == "envelope_mismatch"
                                        && let Ok(Some(existing_tid)) = st
                                            .delegation_store
                                            .find_task_id_by_owner_and_request_id(
                                                &current.owner,
                                                &fallback_req_id,
                                            )
                                    {
                                        adopt_convergence_next_produce_task_locked(
                                            &mut current,
                                            pos,
                                            &step_id,
                                            tier,
                                            iteration,
                                            &existing_tid,
                                            suppress,
                                            &st,
                                            now,
                                        );
                                    } else {
                                        current.steps[pos].state = "failed".into();
                                        current.steps[pos].error =
                                            Some(format_admission_refusal_error(
                                                Some("convergence_produce_failed"),
                                                &result,
                                                code,
                                                "",
                                                768,
                                            ));
                                        current.steps[pos].error_detail =
                                            extract_admission_error_detail(&result);
                                        current.steps[pos].finished_at = Some(now);
                                        if let Some(cs) =
                                            current.steps[pos].convergence_state.as_mut()
                                        {
                                            cs.phase = "done".into();
                                            cs.outcome = Some("failed".into());
                                        }
                                    }
                                }
                                other => {
                                    current.steps[pos].state = "failed".into();
                                    current.steps[pos].error = Some(
                                        format!("convergence_produce_unexpected:{other:?}")
                                            .chars()
                                            .take(256)
                                            .collect(),
                                    );
                                    current.steps[pos].finished_at = Some(now);
                                    if let Some(cs) = current.steps[pos].convergence_state.as_mut()
                                    {
                                        cs.phase = "done".into();
                                        cs.outcome = Some("failed".into());
                                    }
                                }
                            }
                        }
                        let _ = propagate_graph_state(&mut current, now);
                        current.updated_at = now;
                        persist_graph_with_pending_metrics(&st, &mut current, now);
                    } else {
                        let orphan_tid = continued.map(|(ptid, _)| ptid).or_else(|| {
                            fallback_response.and_then(|resp| match resp {
                                DaemonToWrapper::NativeDelegationResult { result }
                                    if result["status"] != "refused" =>
                                {
                                    result["task_id"].as_str().map(str::to_owned)
                                }
                                _ => None,
                            })
                        });
                        drop(st);
                        if let Some(tid) = orphan_tid {
                            let _ = cancel_task_for_graph(&graph_snapshot, &tid, &state_bg);
                        }
                    }
                },
            );
        }
        GraphLaunchJob::MapItemDispatch {
            graph: graph_snapshot,
            idx,
            item_index,
            slot_id,
            continue_task_id,
            continue_request_id,
            continue_task,
            fallback_delegation,
        } => {
            let graph_id = graph_snapshot.graph_id.clone();
            let step_id = graph_snapshot.steps[idx].step_id.clone();
            let fallback_req_id = fallback_delegation.request_id.clone();
            let suppress = graph_snapshot.notify_policy == GraphNotifyPolicy::OnGraphDoneOrFailure;
            let launch_key = format!("{graph_id}:{step_id}:map:item:{item_index}");
            spawn_graph_launch_thread(
                state,
                launch_key.clone(),
                format!("bridget-map-{}-{}", &step_id, item_index),
                move || {
                    let exec_tag = format!("{step_id}-map-{item_index}");
                    let mut continued: Option<(String, u32)> = None;
                    let mut fallback_response: Option<DaemonToWrapper> = None;

                    match prepare_exec_conn(&graph_snapshot, &exec_tag, &state_bg) {
                        Ok((exec_conn, guard)) => {
                            if let Some(tid) = continue_task_id.as_deref() {
                                let cont_resp = continue_graph_task_with_retry(
                                    &exec_conn,
                                    tid.to_string(),
                                    continue_request_id,
                                    continue_task,
                                    graph_snapshot.attested_permissions.clone(),
                                    &state_bg,
                                );
                                if let DaemonToWrapper::NativeDelegationResult { result } =
                                    cont_resp
                                    && result["status"] != "refused"
                                {
                                    let round =
                                        result["round"].as_u64().map(|r| r as u32).unwrap_or(2);
                                    continued = Some((tid.to_string(), round));
                                }
                            }
                            if continued.is_none() {
                                let (resp, _) = admit_graph_delegation_with_retry(
                                    &exec_conn,
                                    fallback_delegation,
                                    guard.new_launch_permissions(&graph_snapshot),
                                    None,
                                    None,
                                    &state_bg,
                                    None,
                                    None,
                                    false,
                                );
                                fallback_response = Some(resp);
                            }
                        }
                        Err(code) => {
                            fallback_response = Some(DaemonToWrapper::NativeDelegationResult {
                                result: graph_failure(
                                    &code,
                                    "Contexte parent révoqué ou indisponible.",
                                ),
                            });
                        }
                    }

                    let mut st = state_bg.lock().recover_poison();
                    st.graph_launching_steps.remove(&launch_key);
                    if let Ok(Some(mut current)) = st.delegation_store.get_graph(&graph_id)
                        && let Some(pos) = current.steps.iter().position(|s| s.step_id == step_id)
                        && current.steps[pos].state == "running"
                        && current.steps[pos]
                            .map_state
                            .as_ref()
                            .and_then(|ms| ms.items.get(item_index))
                            .is_some_and(|it| it.state == "launching")
                    {
                        let now = unix_timestamp();
                        if let Some((tid, expected_round)) = continued {
                            if let Some(ms) = current.steps[pos].map_state.as_mut() {
                                if let Some(it) = ms.items.get_mut(item_index) {
                                    it.state = "running".into();
                                    it.task_id = Some(tid.clone());
                                    it.expected_round = expected_round;
                                    it.reused_worker = true;
                                }
                                if let Some(slot) =
                                    ms.worker_slots.iter_mut().find(|s| s.slot_id == slot_id)
                                {
                                    slot.task_id = Some(tid);
                                }
                                ms.reused_worker_hits = ms.reused_worker_hits.saturating_add(1);
                            }
                        } else if let Some(response) = fallback_response {
                            match response {
                                DaemonToWrapper::NativeDelegationResult { result }
                                    if result["status"] != "refused"
                                        && result["task_id"].as_str().is_some() =>
                                {
                                    let new_tid = result["task_id"].as_str().unwrap().to_string();
                                    if let Some(ms) = current.steps[pos].map_state.as_mut() {
                                        if let Some(it) = ms.items.get_mut(item_index) {
                                            it.state = "running".into();
                                            it.task_id = Some(new_tid.clone());
                                            it.expected_round = 1;
                                            it.reused_worker = false;
                                            it.error = None;
                                            it.retry_after = None;
                                        }
                                        if let Some(slot) = ms
                                            .worker_slots
                                            .iter_mut()
                                            .find(|s| s.slot_id == slot_id)
                                        {
                                            slot.task_id = Some(new_tid.clone());
                                            slot.rounds_completed = 0;
                                        }
                                    }
                                    let _ = st.delegation_store.bind_graph_step_task(
                                        &new_tid, &graph_id, &step_id, suppress,
                                    );
                                }
                                DaemonToWrapper::NativeDelegationResult { result } => {
                                    let code = result["code"]
                                        .as_str()
                                        .or_else(|| result["error"].as_str())
                                        .unwrap_or("map_admission_refused");
                                    if code == "envelope_mismatch"
                                        && let Ok(Some(existing_tid)) = st
                                            .delegation_store
                                            .find_task_id_by_owner_and_request_id(
                                                &current.owner,
                                                &fallback_req_id,
                                            )
                                    {
                                        if let Some(ms) = current.steps[pos].map_state.as_mut() {
                                            if let Some(it) = ms.items.get_mut(item_index) {
                                                it.state = "running".into();
                                                it.task_id = Some(existing_tid.clone());
                                                it.expected_round = 1;
                                                it.reused_worker = false;
                                            }
                                            if let Some(slot) = ms
                                                .worker_slots
                                                .iter_mut()
                                                .find(|s| s.slot_id == slot_id)
                                            {
                                                slot.task_id = Some(existing_tid.clone());
                                                slot.rounds_completed = 0;
                                            }
                                        }
                                        let _ = st.delegation_store.bind_graph_step_task(
                                            &existing_tid,
                                            &graph_id,
                                            &step_id,
                                            suppress,
                                        );
                                    } else if let Some(new_key) = map_item_transient_refusal(code)
                                        && let Some(ms) = current.steps[pos].map_state.as_mut()
                                        && ms.items.get(item_index).is_some_and(|it| {
                                            (it.admission_retries as usize)
                                                < MAP_ITEM_ADMISSION_RETRY_DELAYS_SECS.len()
                                        })
                                    {
                                        // Refus passager (verrou, plafond) : remettre en file,
                                        // jamais en échec tant que les reprises restent bornées.
                                        if let Some(it) = ms.items.get_mut(item_index) {
                                            let delay = MAP_ITEM_ADMISSION_RETRY_DELAYS_SECS
                                                [it.admission_retries as usize];
                                            it.admission_retries += 1;
                                            if new_key {
                                                it.key_generation += 1;
                                            }
                                            it.state = "pending".into();
                                            it.worker_slot = None;
                                            it.started_at = None;
                                            it.retry_after = Some(now + delay);
                                            it.error = Some(format!(
                                                "admission_retry_scheduled:{code} (reprise {}/{} dans {delay} s)",
                                                it.admission_retries,
                                                MAP_ITEM_ADMISSION_RETRY_DELAYS_SECS.len()
                                            ));
                                        }
                                        if let Some(slot) = ms
                                            .worker_slots
                                            .iter_mut()
                                            .find(|s| s.slot_id == slot_id)
                                        {
                                            slot.busy = false;
                                        }
                                    } else {
                                        apply_map_item_failed(
                                            &mut current,
                                            pos,
                                            item_index,
                                            false,
                                            Some(format_admission_refusal_error(
                                                None, &result, code, "", 768,
                                            )),
                                            now,
                                        );
                                        if current.steps[pos].error_detail.is_none() {
                                            current.steps[pos].error_detail =
                                                extract_admission_error_detail(&result);
                                        }
                                    }
                                }
                                other => {
                                    apply_map_item_failed(
                                        &mut current,
                                        pos,
                                        item_index,
                                        false,
                                        Some(
                                            format!("map_unexpected:{other:?}")
                                                .chars()
                                                .take(256)
                                                .collect(),
                                        ),
                                        now,
                                    );
                                }
                            }
                        }
                        let _ = propagate_graph_state(&mut current, now);
                        current.updated_at = now;
                        persist_graph_with_pending_metrics(&st, &mut current, now);
                    } else {
                        let orphan_tid = continued.map(|(tid, _)| tid).or_else(|| {
                            fallback_response.and_then(|resp| match resp {
                                DaemonToWrapper::NativeDelegationResult { result }
                                    if result["status"] != "refused" =>
                                {
                                    result["task_id"].as_str().map(str::to_owned)
                                }
                                _ => None,
                            })
                        });
                        drop(st);
                        if let Some(tid) = orphan_tid {
                            let _ = cancel_task_for_graph(&graph_snapshot, &tid, &state_bg);
                        }
                    }
                },
            );
        }
        GraphLaunchJob::EscalationCandidateProduce {
            graph: graph_snapshot,
            idx,
            candidate_id,
            delegation,
            producer_source,
        } => {
            let graph_id = graph_snapshot.graph_id.clone();
            let step_id = graph_snapshot.steps[idx].step_id.clone();
            let cand_prod_req_id = delegation.request_id.clone();
            let suppress = graph_snapshot.notify_policy == GraphNotifyPolicy::OnGraphDoneOrFailure;
            let launch_key = format!("{graph_id}:{step_id}:esc_cand:{candidate_id}:produce");
            spawn_graph_launch_thread(
                state,
                launch_key.clone(),
                format!("bridget-esc-prod-{}-c{}", &step_id, candidate_id),
                move || {
                    let exec_tag = format!("{step_id}-esc-c{candidate_id}-prod");
                    let response = match prepare_exec_conn(&graph_snapshot, &exec_tag, &state_bg) {
                        Ok((exec_conn, guard)) => {
                            admit_graph_delegation_with_retry(
                                &exec_conn,
                                delegation,
                                guard.new_launch_permissions(&graph_snapshot),
                                None,
                                None,
                                &state_bg,
                                None,
                                producer_source.as_ref(),
                                false,
                            )
                            .0
                        }
                        Err(code) => DaemonToWrapper::NativeDelegationResult {
                            result: graph_failure(
                                &code,
                                "Contexte parent révoqué ou indisponible.",
                            ),
                        },
                    };

                    let mut st = state_bg.lock().recover_poison();
                    st.graph_launching_steps.remove(&launch_key);
                    if let Ok(Some(mut current)) = st.delegation_store.get_graph(&graph_id)
                        && let Some(pos) = current.steps.iter().position(|s| s.step_id == step_id)
                        && current.steps[pos].state == "running"
                        && current.steps[pos]
                            .convergence_state
                            .as_ref()
                            .is_some_and(|cs| {
                                cs.phase == "escalating_candidates"
                                    && cs.escalation_candidates.iter().any(|c| {
                                        c.candidate_id == candidate_id
                                            && c.phase == "launching_produce"
                                    })
                            })
                    {
                        let now = unix_timestamp();
                        match response {
                            DaemonToWrapper::NativeDelegationResult { result }
                                if result["status"] != "refused"
                                    && result["task_id"].as_str().is_some() =>
                            {
                                let tid = result["task_id"].as_str().unwrap().to_string();
                                if let Some(cs) = current.steps[pos].convergence_state.as_mut()
                                    && let Some(cand) = cs
                                        .escalation_candidates
                                        .iter_mut()
                                        .find(|c| c.candidate_id == candidate_id)
                                {
                                    cand.phase = "producing".into();
                                    cand.producer_task_id = Some(tid.clone());
                                }
                                let _ = st
                                    .delegation_store
                                    .bind_graph_step_task(&tid, &graph_id, &step_id, suppress);
                            }
                            DaemonToWrapper::NativeDelegationResult { result } => {
                                let code = result["code"]
                                    .as_str()
                                    .or_else(|| result["error"].as_str())
                                    .unwrap_or("candidate_produce_refused");
                                if code == "envelope_mismatch"
                                    && let Ok(Some(tid)) =
                                        st.delegation_store.find_task_id_by_owner_and_request_id(
                                            &current.owner,
                                            &cand_prod_req_id,
                                        )
                                {
                                    if let Some(cs) = current.steps[pos].convergence_state.as_mut()
                                        && let Some(cand) = cs
                                            .escalation_candidates
                                            .iter_mut()
                                            .find(|c| c.candidate_id == candidate_id)
                                    {
                                        cand.phase = "producing".into();
                                        cand.producer_task_id = Some(tid.clone());
                                    }
                                    let _ = st
                                        .delegation_store
                                        .bind_graph_step_task(&tid, &graph_id, &step_id, suppress);
                                } else {
                                    if let Some(cs) = current.steps[pos].convergence_state.as_mut()
                                        && let Some(cand) = cs
                                            .escalation_candidates
                                            .iter_mut()
                                            .find(|c| c.candidate_id == candidate_id)
                                    {
                                        cand.phase = "failed".into();
                                        cand.reason = Some(format_admission_refusal_error(
                                            None, &result, code, "", 640,
                                        ));
                                    }
                                    if current.steps[pos].error_detail.is_none() {
                                        current.steps[pos].error_detail =
                                            extract_admission_error_detail(&result);
                                    }
                                    finalize_candidates_if_all_failed(&mut current.steps[pos], now);
                                }
                            }
                            other => {
                                if let Some(cs) = current.steps[pos].convergence_state.as_mut()
                                    && let Some(cand) = cs
                                        .escalation_candidates
                                        .iter_mut()
                                        .find(|c| c.candidate_id == candidate_id)
                                {
                                    cand.phase = "failed".into();
                                    cand.reason = Some(
                                        format!("candidate_produce_unexpected:{other:?}")
                                            .chars()
                                            .take(256)
                                            .collect(),
                                    );
                                }
                                finalize_candidates_if_all_failed(&mut current.steps[pos], now);
                            }
                        }
                        let _ = propagate_graph_state(&mut current, now);
                        current.updated_at = now;
                        persist_graph_with_pending_metrics(&st, &mut current, now);
                    } else if let DaemonToWrapper::NativeDelegationResult { result } = response
                        && result["status"] != "refused"
                        && let Some(orphan_tid) = result["task_id"].as_str().map(str::to_owned)
                    {
                        drop(st);
                        let _ = cancel_task_for_graph(&graph_snapshot, &orphan_tid, &state_bg);
                    }
                },
            );
        }
        GraphLaunchJob::EscalationCandidateGate {
            graph: graph_snapshot,
            idx,
            candidate_id,
            producer_task_id,
            expected_commit,
            gate,
        } => {
            let graph_id = graph_snapshot.graph_id.clone();
            let step_id = graph_snapshot.steps[idx].step_id.clone();
            let launch_key = format!("{graph_id}:{step_id}:esc_cand:{candidate_id}:gate");
            spawn_graph_launch_thread(
                state,
                launch_key.clone(),
                format!("bridget-esc-gate-{}-c{}", &step_id, candidate_id),
                move || {
                    let gate_res = super::native_delegation::run_deterministic_gate_for_task_pub(
                        &state_bg,
                        &producer_task_id,
                        &expected_commit,
                        &gate.argv,
                        gate.timeout_secs,
                    );
                    let mut st = state_bg.lock().recover_poison();
                    st.graph_launching_steps.remove(&launch_key);
                    if let Ok(Some(mut current)) = st.delegation_store.get_graph(&graph_id)
                        && let Some(pos) = current.steps.iter().position(|s| s.step_id == step_id)
                        && current.steps[pos].state == "running"
                        && current.steps[pos]
                            .convergence_state
                            .as_ref()
                            .is_some_and(|cs| {
                                cs.phase == "escalating_candidates"
                                    && cs.escalation_candidates.iter().any(|c| {
                                        c.candidate_id == candidate_id
                                            && c.phase == "launching_gate"
                                    })
                            })
                    {
                        let now = unix_timestamp();
                        apply_escalation_candidate_gate(
                            &mut current.steps[pos],
                            candidate_id,
                            gate_res,
                            now,
                        );
                        let _ = propagate_graph_state(&mut current, now);
                        current.updated_at = now;
                        persist_graph_with_pending_metrics(&st, &mut current, now);
                    }
                },
            );
        }
        GraphLaunchJob::EscalationCandidateVerify {
            graph: graph_snapshot,
            idx,
            candidate_id,
            mut delegation,
            producer_source,
            auto_orthogonal,
        } => {
            let graph_id = graph_snapshot.graph_id.clone();
            let step_id = graph_snapshot.steps[idx].step_id.clone();
            let cand_verify_req_id = delegation.request_id.clone();
            let suppress = graph_snapshot.notify_policy == GraphNotifyPolicy::OnGraphDoneOrFailure;
            let launch_key = format!("{graph_id}:{step_id}:esc_cand:{candidate_id}:verify");
            spawn_graph_launch_thread(
                state,
                launch_key.clone(),
                format!("bridget-esc-ver-{}-c{}", &step_id, candidate_id),
                move || {
                    let step_snap = &graph_snapshot.steps[idx];
                    let cand_snap = step_snap.convergence_state.as_ref().and_then(|cs| {
                        cs.escalation_candidates
                            .iter()
                            .find(|c| c.candidate_id == candidate_id)
                    });
                    let prod_tid = cand_snap.and_then(|c| c.producer_task_id.as_deref());
                    let head_sha = cand_snap.and_then(|c| c.producer_commit.as_deref());
                    let gate_summary = cand_snap.and_then(|c| {
                        let passed = c.gate_passed?;
                        let cmd = step_snap
                            .convergence
                            .as_ref()
                            .and_then(|cv| cv.gate.as_ref())
                            .map(|g| g.argv.join(" "))
                            .unwrap_or_default();
                        let tag = if passed { "PASS" } else { "FAIL" };
                        Some(format!("{tag} — `{cmd}`"))
                    });
                    enrich_verifier_delegation_with_git_diff(
                        &state_bg,
                        step_snap,
                        prod_tid,
                        head_sha,
                        gate_summary,
                        &mut delegation,
                    );
                    let aligned_verify_machine = delegation.machine_id.clone();
                    let exec_tag = format!("{step_id}-esc-c{candidate_id}-ver");
                    let response = match prepare_exec_conn(&graph_snapshot, &exec_tag, &state_bg) {
                        Ok((exec_conn, guard)) => {
                            admit_graph_delegation_with_retry(
                                &exec_conn,
                                delegation,
                                guard.new_launch_permissions(&graph_snapshot),
                                None,
                                None,
                                &state_bg,
                                None,
                                producer_source.as_ref(),
                                auto_orthogonal,
                            )
                            .0
                        }
                        Err(code) => DaemonToWrapper::NativeDelegationResult {
                            result: graph_failure(
                                &code,
                                "Contexte parent révoqué ou indisponible.",
                            ),
                        },
                    };

                    let mut st = state_bg.lock().recover_poison();
                    st.graph_launching_steps.remove(&launch_key);
                    if let Ok(Some(mut current)) = st.delegation_store.get_graph(&graph_id)
                        && let Some(pos) = current.steps.iter().position(|s| s.step_id == step_id)
                        && current.steps[pos].state == "running"
                        && current.steps[pos]
                            .convergence_state
                            .as_ref()
                            .is_some_and(|cs| {
                                cs.phase == "escalating_candidates"
                                    && cs.escalation_candidates.iter().any(|c| {
                                        c.candidate_id == candidate_id
                                            && c.phase == "launching_verify"
                                    })
                            })
                    {
                        let now = unix_timestamp();
                        match response {
                            DaemonToWrapper::NativeDelegationResult { result }
                                if result["status"] != "refused"
                                    && result["task_id"].as_str().is_some() =>
                            {
                                let tid = result["task_id"].as_str().unwrap().to_string();
                                if let Some(cs) = current.steps[pos].convergence_state.as_mut()
                                    && let Some(cand) = cs
                                        .escalation_candidates
                                        .iter_mut()
                                        .find(|c| c.candidate_id == candidate_id)
                                {
                                    cand.phase = "verifying".into();
                                    cand.verifier_task_id = Some(tid.clone());
                                }
                                let _ = st
                                    .delegation_store
                                    .bind_graph_step_task(&tid, &graph_id, &step_id, suppress);
                            }
                            DaemonToWrapper::NativeDelegationResult { result } => {
                                let code = result["code"]
                                    .as_str()
                                    .or_else(|| result["error"].as_str())
                                    .unwrap_or("candidate_verify_refused");
                                if code == "envelope_mismatch"
                                    && let Ok(Some(tid)) =
                                        st.delegation_store.find_task_id_by_owner_and_request_id(
                                            &current.owner,
                                            &cand_verify_req_id,
                                        )
                                {
                                    if let Some(cs) = current.steps[pos].convergence_state.as_mut()
                                        && let Some(cand) = cs
                                            .escalation_candidates
                                            .iter_mut()
                                            .find(|c| c.candidate_id == candidate_id)
                                    {
                                        cand.phase = "verifying".into();
                                        cand.verifier_task_id = Some(tid.clone());
                                    }
                                    let _ = st
                                        .delegation_store
                                        .bind_graph_step_task(&tid, &graph_id, &step_id, suppress);
                                } else {
                                    let requested_verify_machine = current.steps[pos]
                                        .convergence
                                        .as_ref()
                                        .and_then(|c| c.verify.machine_id.clone());
                                    let hint = verify_admission_failure_hint(
                                        code,
                                        requested_verify_machine.as_deref(),
                                        aligned_verify_machine.as_deref(),
                                    );
                                    let hint = hint.as_str();
                                    if let Some(cs) = current.steps[pos].convergence_state.as_mut()
                                        && let Some(cand) = cs
                                            .escalation_candidates
                                            .iter_mut()
                                            .find(|c| c.candidate_id == candidate_id)
                                    {
                                        cand.phase = "failed".into();
                                        cand.reason = Some(format_admission_refusal_error(
                                            None, &result, code, hint, 768,
                                        ));
                                    }
                                    if current.steps[pos].error_detail.is_none() {
                                        current.steps[pos].error_detail =
                                            extract_admission_error_detail(&result);
                                    }
                                    finalize_candidates_if_all_failed(&mut current.steps[pos], now);
                                }
                            }
                            other => {
                                if let Some(cs) = current.steps[pos].convergence_state.as_mut()
                                    && let Some(cand) = cs
                                        .escalation_candidates
                                        .iter_mut()
                                        .find(|c| c.candidate_id == candidate_id)
                                {
                                    cand.phase = "failed".into();
                                    cand.reason = Some(
                                        format!("candidate_verify_unexpected:{other:?}")
                                            .chars()
                                            .take(256)
                                            .collect(),
                                    );
                                }
                                finalize_candidates_if_all_failed(&mut current.steps[pos], now);
                            }
                        }
                        let _ = propagate_graph_state(&mut current, now);
                        current.updated_at = now;
                        persist_graph_with_pending_metrics(&st, &mut current, now);
                    } else if let DaemonToWrapper::NativeDelegationResult { result } = response
                        && result["status"] != "refused"
                        && let Some(orphan_tid) = result["task_id"].as_str().map(str::to_owned)
                    {
                        drop(st);
                        let _ = cancel_task_for_graph(&graph_snapshot, &orphan_tid, &state_bg);
                    }
                },
            );
        }
        GraphLaunchJob::GraphLand {
            graph_id,
            launch_key,
            prepared,
        } => {
            spawn_graph_launch_thread(
                state,
                launch_key.clone(),
                "bridget-graph-land".into(),
                move || {
                    let now_exec = unix_timestamp();
                    let receipt = match prepared.repo_cwd_opt.as_deref() {
                        Some(repo_cwd) => {
                            let gate_argv_ref =
                                prepared.leaf_gate.as_ref().map(|(a, _)| a.as_slice());
                            let gate_to =
                                prepared.leaf_gate.as_ref().map(|(_, t)| *t).unwrap_or(120);
                            super::graph_git_train::execute_on_approve_land(
                                repo_cwd,
                                &graph_id,
                                &prepared.policy,
                                prepared.origin_base.as_deref(),
                                &prepared.leaf_commits,
                                gate_argv_ref,
                                gate_to,
                                now_exec,
                            )
                        }
                        None => json!({
                            "status": "skipped_remote_or_missing_cwd",
                            "recorded_at": now_exec,
                        }),
                    };
                    let mut land_controls = Vec::new();
                    {
                        let mut st = state_bg.lock().recover_poison();
                        st.graph_launching_steps.remove(&launch_key);
                        if let Ok(Some(mut current)) = st.delegation_store.get_graph(&graph_id) {
                            let now_done = unix_timestamp();
                            if current.land_receipt.is_none() {
                                current.land_receipt = Some(receipt);
                            }
                            if current.state != "running"
                                && current.on_complete_handoff.is_some()
                                && current.handoff_receipt.is_none()
                            {
                                let _ = maybe_dispatch_graph_handoff(
                                    &mut st,
                                    &mut current,
                                    now_done,
                                    &mut land_controls,
                                );
                            }
                            if current.state != "running" && !current.notice_sent {
                                let _ = maybe_send_graph_terminal_notice(
                                    &mut st,
                                    &mut current,
                                    &mut land_controls,
                                );
                            }
                            current.updated_at = now_done;
                            persist_graph_with_pending_metrics(&st, &mut current, now_done);
                        }
                    }
                    if !land_controls.is_empty() {
                        let _ = execute_controls(land_controls);
                    }
                },
            );
        }
    }
}

/// Vrai quand `request_id` désigne une étape d'un graphe de `owner` déjà close sans
/// tâche (échec d'admission, annulation, saut). Le graphe a rendu son issue au parent :
/// aucune reprise d'admission orpheline ne doit lancer de mission sous cette clé.
pub(super) fn graph_step_closed_without_task(
    store: &crate::delegation::DelegationStore,
    owner: &str,
    request_id: &str,
) -> Result<bool, String> {
    for (pos, _) in request_id.rmatch_indices(':') {
        if let Some(graph) = store.graph_by_owner_request(owner, &request_id[..pos])? {
            return Ok(graph.steps.iter().any(|step| {
                step.delegation.request_id == request_id
                    && step.task_id.is_none()
                    && matches!(step.state.as_str(), "failed" | "cancelled" | "skipped")
            }));
        }
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::delegation::DelegationStore;
    use bridget_transport::protocol::GraphConvergenceLoop;
    use bridget_transport::protocol::{AutoDelegateWorkload, DelegateGraphStep};

    #[test]
    fn existing_graph_access_refusals_keep_the_owner_boundary_and_never_request_submission() {
        let (mut st, config) =
            super::super::presence_tests::state_with_registered_agent("graph-access-guidance");
        let project = bridget_transport::protocol::CommunicationProject {
            host: "test".into(),
            root: "/tmp/graph-access".into(),
        };
        for owner in ["owner", "peer"] {
            st.graph_exec_identities.insert(
                owner.into(),
                (
                    owner.into(),
                    format!("{owner}-instance"),
                    Some(project.clone()),
                ),
            );
        }
        let graph: NativeGraphRecord = serde_json::from_value(json!({
            "graph_id": "graph-existing",
            "owner": "owner",
            "owner_instance": "owner-instance",
            "request_id": "graph-access",
            "on_failure": GraphFailurePolicy::StopDependents,
            "notify_policy": GraphNotifyPolicy::OnGraphDoneOrFailure,
            "communication_project": project,
            "state": "running",
            "topological_order": [],
            "steps": [],
            "created_at": 1,
            "updated_at": 1
        }))
        .unwrap();
        st.delegation_store.save_graph(&graph).unwrap();
        let state = Arc::new(Mutex::new(st));
        assert_eq!(
            handle_status("owner", &graph.graph_id, None, &state)["graph_id"],
            graph.graph_id
        );
        for operation in [handle_status, handle_cancel] {
            let peer = operation("peer", &graph.graph_id, None, &state);
            assert_eq!(peer, operation("peer", "graph-missing", None, &state));
            assert_eq!(peer["code"], "graph_not_found");
            let action = peer["next_action"].as_str().unwrap();
            assert!(action.contains("fil propriétaire"));
            assert!(!action.contains("soumettez"));
            assert_eq!(peer["detail"]["next_action"], action);
            let unauthenticated = operation("unknown", &graph.graph_id, None, &state);
            assert_eq!(unauthenticated["code"], "identity_unavailable");
            assert_eq!(
                unauthenticated["next_action"],
                GRAPH_OWNER_ACCESS_NEXT_ACTION
            );
        }
        assert_eq!(
            state
                .lock()
                .unwrap()
                .delegation_store
                .get_graph(&graph.graph_id)
                .unwrap(),
            Some(graph)
        );
        drop(state);
        let _ = std::fs::remove_file(config.db_path);
    }

    fn sample_auto(task: &str) -> AutoDelegateV2 {
        AutoDelegateV2 {
            context: None,
            request_id: String::new(),
            machine_id: None,
            project_id: None,
            engine: Some("codex".into()),
            connection_id: None,
            model: None,
            effort: None,
            service_tier: None,
            workload: AutoDelegateWorkload::General,
            expected_base_commit: None,
            task: task.into(),
            cwd: "/tmp/demo".into(),
            posture: None,
            reply_timeout: None,
            workspace: None,
            resume_task_id: None,
            keep_alive_secs: None,
            brief: None,
            child_requests: None,
            urgent: None,
            deliverable: None,
            roadmap_ref: None,
            tier: None,
            pin: None,
            quota_fallback_authorized: None,
            resume_on_limit: None,
            agent_type: None,
        }
    }

    fn sample_step(id: &str, deps: &[&str], task: &str) -> DelegateGraphStep {
        DelegateGraphStep {
            step_id: id.into(),
            depends_on: deps.iter().map(|s| (*s).into()).collect(),
            base_from_step: None,
            pass_dependency_results: true,
            when: GraphStepCondition::AllSucceeded,
            when_outcomes: Vec::new(),
            model_tier: None,
            tier: None,
            pin: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            blackboard_reads: Vec::new(),
            blackboard_writes: Vec::new(),
            roadmap_ref: None,
            delegation: sample_auto(task),
            convergence: None,
            map: None,
        }
    }

    fn graph332(steps: Vec<NativeGraphStepRecord>) -> NativeGraphRecord {
        serde_json::from_value(json!({
            "graph_id":"graph-332", "owner":"owner", "owner_instance":"inst",
            "request_id":"request-332", "on_failure":GraphFailurePolicy::StopDependents,
            "notify_policy":GraphNotifyPolicy::OnGraphDoneOrFailure,
            "state":"running", "topological_order":[], "steps":steps, "created_at":1,"updated_at":1
        }))
        .unwrap()
    }

    fn item332(id: &str) -> NativeGraphStepRecord {
        let mut step = review_step(2, false);
        step.step_id = id.into();
        step.delegation = sample_auto(&format!(
            "Relire le fichier prive-{id} et vérifier toutes les références"
        ));
        step.delegation.request_id = format!("req-{id}");
        step.delegation.posture = Some(SpawnPosture::Discovery);
        step.convergence = None;
        step.convergence_state = None;
        step
    }

    #[test]
    fn graph_turn_renewal_only_uses_the_same_live_interactive_parent_for_new_work() {
        let (mut st, _config) =
            super::super::presence_tests::state_with_registered_agent("graph-turn");
        let (writer, _reader) = super::super::presence_tests::control_socket("graph-turn");
        st.connections.insert("conn-1".into(), writer);
        let mut graph = graph332(vec![item332("lots")]);
        (graph.owner, graph.owner_instance) = live_connection_identity(&st, "conn-1").unwrap();
        let frozen = ProviderPermissions {
            version: 1,
            source: "native_wrapper".into(),
            run_id: "initial".into(),
            provider_session_id: "same-session".into(),
            provider_instance_id: graph.owner_instance.clone(),
            revision: 1,
            driver: "codex_app_server".into(),
            cwd: "/tmp/graph-turn".into(),
            runtime_mode: "full-access".into(),
            interaction_mode: "default".into(),
            provider_policy: json!({"kind":"codex","approval_policy":"never","approvals_reviewer":"user",
                "sandbox_policy":{"type":"dangerFullAccess"}}),
        };
        graph.attested_permissions = Some(frozen.clone());
        let before = graph.clone();
        let mut fresh = frozen.clone();
        fresh.run_id = "next".into();
        st.native_permission_facts
            .insert("conn-1".into(), (fresh.clone(), None));
        let state = Arc::new(Mutex::new(st));
        let (_, guard) = prepare_exec_conn(&graph, "lots-map-4", &state).unwrap();
        assert_ne!(graph.attested_permissions.as_ref(), Some(&fresh));
        assert_eq!(guard.new_launch_permissions(&graph), Some(fresh.clone()));
        state
            .lock()
            .unwrap()
            .managed_by_instance
            .insert(graph.owner_instance.clone(), "mission".into());
        assert_eq!(guard.new_launch_permissions(&graph), Some(frozen.clone()));
        state
            .lock()
            .unwrap()
            .managed_by_instance
            .remove(&graph.owner_instance);
        let mut other = graph.clone();
        other.owner_instance = "offline".into();
        let (_, offline) = prepare_exec_conn(&other, "offline", &state).unwrap();
        assert!(offline.installed);
        assert_eq!(offline.new_launch_permissions(&other), Some(frozen.clone()));
        assert_eq!(graph, before);
        for (field, value) in [
            ("provider_session_id", json!("different")),
            ("provider_instance_id", json!("different")),
            ("version", json!(2)),
            ("revision", json!(2)),
            ("cwd", json!("/elsewhere")),
            ("driver", json!("other")),
            ("runtime_mode", json!("other")),
            ("interaction_mode", json!("plan")),
            ("provider_policy", json!({})),
            ("source", json!("provider_turn")),
            ("run_id", json!("")),
        ] {
            let mut fact = serde_json::to_value(&fresh).unwrap();
            fact[field] = value;
            state.lock().unwrap().native_permission_facts.insert(
                "conn-1".into(),
                (serde_json::from_value(fact).unwrap(), None),
            );
            assert_eq!(
                guard.new_launch_permissions(&graph),
                Some(frozen.clone()),
                "{field}"
            );
        }
        state
            .lock()
            .unwrap()
            .native_permission_facts
            .insert("conn-1".into(), (fresh.clone(), Some("unrelated".into())));
        assert_eq!(guard.new_launch_permissions(&graph), Some(frozen.clone()));
        state
            .lock()
            .unwrap()
            .native_permission_facts
            .remove("conn-1");
        assert_eq!(guard.new_launch_permissions(&graph), Some(frozen));
        assert_eq!(graph, before);
    }

    #[test]
    fn incident332_map_hint_is_specific_private_and_read_only() {
        let mut graph = graph332(vec![item332("a"), item332("b"), item332("c")]);
        let before = graph.clone();
        let hint = submission_view(&graph, None)["orchestration_hint"].clone();
        assert_eq!(hint["kind"], "map_candidate");
        assert_eq!(hint["step_ids"], json!(["a", "b", "c"]));
        assert_eq!(hint["max_concurrency"], 3);
        assert!(!hint.to_string().contains("prive-"));
        assert_eq!(graph, before);
        graph.steps[2].delegation.cwd = "/different".into();
        assert_eq!(
            submission_view(&graph, None)["orchestration_hint"]["step_ids"],
            json!(["a", "b"])
        );
        graph.steps[1].delegation.task = graph.steps[0].delegation.task.clone();
        assert!(
            submission_view(&graph, None)
                .get("orchestration_hint")
                .is_none()
        );
    }

    #[test]
    fn joined_verification_reports_the_recorded_host_without_replaying_or_rewriting() {
        let mut step = review_step(2, false);
        step.git_join_only = true;
        let sha = "a".repeat(40);
        step.joined_commit = Some(sha.clone());
        step.joined_placement = Some(NativeGraphJoinedPlacement {
            machine_id: "cartae".into(),
            project_id: Some("private-project".into()),
        });
        step.convergence.as_mut().unwrap().verify.pin = Some(
            serde_json::from_value(json!({
                "machine_id":"macbook-m1","strict":true,"reason":"captures sur le poste réservé"
            }))
            .unwrap(),
        );
        step.state = "failed".into();
        let original = "convergence_verify_failed:workspace_base_unavailable: ancien conseil";
        step.error = Some(original.into());
        step.error_detail = Some(json!({"admission":{"state":"not_recorded"}}));
        let graph = graph332(vec![step.clone()]);
        let (st, _config) =
            super::super::presence_tests::state_with_registered_agent("join-placement");
        let hint = build_graph_orchestration_hint(&st, &graph).unwrap();
        assert_eq!(hint["kind"], "join_verifier_placement");
        let view = graph_view(&graph);
        let shown = &view["steps"][0];
        assert_eq!(shown["joined_machine_id"], "cartae");
        assert_eq!(shown["error_detail"]["admission"]["state"], "not_recorded");
        let text = shown["error"].as_str().unwrap();
        for part in [
            "workspace_base_unavailable",
            &sha,
            "cartae",
            "macbook-m1",
            "Ne rejouez pas",
        ] {
            assert!(text.contains(part), "{text}");
        }
        assert!(!text.contains("private-project"));
        assert_eq!(shown["error_detail"]["admission"]["recovery"], text);
        assert_eq!(graph.steps[0].error.as_deref(), Some(original));
        step.convergence_state
            .as_mut()
            .unwrap()
            .last_producer_commit = Some("b".repeat(40));
        assert_eq!(projected_graph_step_error(&step).unwrap(), original);
        step.convergence_state
            .as_mut()
            .unwrap()
            .last_producer_commit = Some(sha);
        step.joined_placement = None;
        assert_eq!(projected_graph_step_error(&step).unwrap(), original);
    }

    #[test]
    fn incident332_repaired_join_feeds_next_step_and_next_merge() {
        let store = DelegationStore::open(std::path::Path::new(":memory:")).unwrap();
        let mut parent = review_step(3, false);
        parent.step_id = "join".into();
        parent.state = "completed".into();
        parent.joined_commit = Some("b".repeat(40));
        parent.git_join_only = true;
        let mut next = sample_auto("suite");
        next.workspace = Some(WorkspaceRequest::CommitView {});
        let (sha, _, _) = resolve_step_base_from_parent(
            std::slice::from_ref(&parent),
            &store,
            "owner",
            "next",
            "join",
            &mut next,
        )
        .unwrap();
        assert_eq!(sha, "a".repeat(40));
        assert_eq!(next.expected_base_commit, Some(sha.clone()));
        assert_eq!(
            collect_step_output_commits(&parent, &store).unwrap(),
            vec![sha]
        );
    }

    #[test]
    fn incident332_repeated_target_and_distinct_constraints() {
        let mut a = item332("a");
        let mut b = item332("b");
        for s in [&mut a, &mut b] {
            s.delegation.task = format!(
                "Fichier {}. Relire le texte avec attention et relever les citations qui ont perdu leur source. Examiner chaque entrée complète et indiquer son origine dans le rapport. Vérifier les dates et donner les preuves dans un tableau pour le fichier {}.",
                s.step_id, s.step_id
            );
        }
        let mut g = graph332(vec![a, b]);
        assert!(map_hint::within(&g).is_some());
        g.steps[1].owned_paths = vec!["src/b".into()];
        assert!(map_hint::within(&g).is_none());
        g.steps[1].owned_paths.clear();
        g.steps[1].delegation.task = "Réaliser une autre mission avec un résultat différent".into();
        assert!(map_hint::within(&g).is_none());
    }

    #[test]
    fn incident332_advice_respects_dependencies_scope_and_isolation() {
        let mut g = graph332(vec![item332("a"), item332("b")]);
        for s in &mut g.steps {
            s.delegation.workspace = Some(WorkspaceRequest::Shared {});
            s.delegation.posture = Some(SpawnPosture::Development);
        }
        assert_eq!(map_hint::within(&g).unwrap()["max_concurrency"], 1);
        let mut child = item332("child");
        child.depends_on = vec!["a".into()];
        g.steps.push(child);
        assert!(map_hint::within(&g).is_none());
        g.steps.pop();
        let other = g.steps.pop().unwrap();
        let mut peer = graph332(vec![other]);
        peer.graph_id = "other".into();
        assert!(map_hint::across(&g, std::slice::from_ref(&peer)).is_some());
        peer.owner = "elsewhere".into();
        assert!(map_hint::across(&g, &[peer]).is_none());
        let make = |id: &str| {
            let mut t = crate::delegation::lineage_test_task(
                id, "owner", "inst", "inst", "child", None, "working", 1,
            );
            let NativeDelegationRequest::Delegate { task, .. } = &mut t.request else {
                panic!()
            };
            *task = item332(id).delegation.task;
            t
        };
        let mut tasks = [make("a"), make("b")];
        let hint = map_hint::standalone(&tasks, "owner", "a").unwrap();
        assert_eq!(hint["kind"], "map_candidate");
        assert!(!hint.to_string().contains("prive-"));
        tasks[0].owner_instance = "elsewhere".into();
        assert!(map_hint::standalone(&tasks, "owner", "a").is_none());
    }

    #[test]
    fn incident332_map_has_no_unique_base_even_before_admission() {
        let mut lot = sample_step("lot", &[], "Traiter les modules");
        lot.map = Some(GraphMapSpec {
            items: vec!["a".into(), "b".into()],
            max_concurrency: 1,
            reuse_workers: false,
            fail_fast: false,
        });
        let mut next = sample_step("suite", &["lot"], "Examiner le résultat");
        next.delegation.posture = Some(SpawnPosture::Discovery);
        next.delegation.workspace = Some(WorkspaceRequest::CommitView {});
        next.base_from_step = Some("lot".into());
        let (code, msg) = validate_and_order_graph(&DelegateGraphRequest {
            request_id: "lot-332".into(),
            title: None,
            roadmap_ref: None,
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            on_complete_handoff: None,
            steps: vec![lot, next],
            on_approve_land: None,
        })
        .unwrap_err();
        assert_eq!(code, "graph_invalid");
        assert!(msg.contains("merge_from_steps"), "{msg}");
    }

    #[test]
    fn incident332_incomplete_map_blocks_join_and_land_without_losing_other_outputs() {
        let (st, _config) = super::super::presence_tests::state_with_registered_agent("map-332");
        let store = &st.delegation_store;
        let mut map = item332("lot");
        map.state = "completed".into();
        let spec = GraphMapSpec {
            items: vec!["x".into(), "y".into()],
            max_concurrency: 2,
            reuse_workers: false,
            fail_fast: false,
        };
        let mut ms = init_map_state(&spec);
        for (item, id) in ms.items.iter_mut().zip(["a", "b"]) {
            let mut task = crate::delegation::lineage_test_task(
                id,
                "owner",
                "inst",
                "inst",
                id,
                None,
                "result_available",
                1,
            );
            task.workspace = Some(crate::delegation::WorkspaceRecord {
                strategy: crate::delegation::WorkspaceStrategy::Worktree,
                commit_view: None,
                state: crate::delegation::WorkspaceState::Kept,
                toplevel: "/tmp".into(),
                path: "/tmp".into(),
                branch: id.into(),
                base_commit: "0".repeat(40),
                head_commit: Some(id.repeat(40)),
                branch_commit: None,
                head_on_branch: Some(true),
                commit_count: Some(1),
                commits: vec![],
                truncated: false,
                dirty: Some(false),
            });
            store
                .insert(&task, &format!("req-{id}"), id.as_bytes())
                .unwrap();
            item.state = "completed".into();
            item.task_id = Some(id.into());
        }
        map.map = Some(spec);
        map.map_state = Some(ms);
        assert_eq!(
            collect_step_output_commits(&map, store).unwrap(),
            vec!["a".repeat(40), "b".repeat(40)]
        );
        let err = resolve_step_base_from_parent(
            std::slice::from_ref(&map),
            store,
            "owner",
            "next",
            "lot",
            &mut sample_auto("suite"),
        )
        .err()
        .unwrap();
        assert!(err.contains("merge_from_steps"));
        map.map_state.as_mut().unwrap().items[1].task_id = None;
        let mut next = item332("next");
        next.merge_from_steps = vec!["lot".into()];
        let err =
            prepare_step_git_join_inputs(&[map.clone(), next], store, &st.registry, 1).unwrap_err();
        assert!(err.contains("git_join_map_incomplete") && err.contains("élément 2"));
        let mut graph = graph332(vec![map]);
        graph.state = "completed".into();
        graph.on_approve_land = Some(bridget_transport::protocol::GraphLandPolicy {
            enabled: true,
            target_branch: "main".into(),
            run_gate_on_batch: true,
        });
        let prepared = prepare_graph_land_train_inputs(store, &st.registry, &graph).unwrap();
        assert_eq!(prepared.input_error, Some(err));
        assert!(prepared.leaf_commits.is_empty());
        assert!(store.get("a").unwrap().is_some());
    }

    #[test]
    fn dag_diamond_topological_order_and_parallel_unlock() {
        let req = DelegateGraphRequest {
            request_id: "dag-1".into(),
            title: Some("Build puis tests parallèles puis synthèse".into()),
            roadmap_ref: None,
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            on_complete_handoff: None,
            steps: vec![
                sample_step("D", &["B", "C"], "Synthèse finale"),
                sample_step("B", &["A"], "Tests unitaires"),
                sample_step("C", &["A"], "Lint + clippy"),
                sample_step("A", &[], "Compilation initiale"),
            ],
            on_approve_land: None,
        };
        let order = validate_and_order_graph(&req).expect("DAG valide");
        assert_eq!(order[0], "A");
        assert_eq!(order[3], "D");
        assert!(order[1..3].contains(&"B".to_string()));
        assert!(order[1..3].contains(&"C".to_string()));

        let mut graph = NativeGraphRecord {
            graph_id: "graph-test".into(),
            owner: "owner-1".into(),
            owner_instance: "inst-1".into(),
            request_id: "dag-1".into(),
            title: req.title.clone(),
            roadmap_ref: None,
            bridget_build_id: String::new(),
            on_failure: req.on_failure,
            notify_policy: req.notify_policy,
            budget: None,
            budget_usage: NativeGraphBudgetUsage::default(),
            on_complete_handoff: None,
            handoff_receipt: None,
            on_approve_land: None,
            land_receipt: None,
            blackboard: BTreeMap::new(),
            state: "running".into(),
            topological_order: order,
            steps: req
                .steps
                .into_iter()
                .map(|s| NativeGraphStepRecord {
                    step_id: s.step_id,
                    depends_on: s.depends_on,
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: s.pass_dependency_results,
                    when: s.when,
                    when_outcomes: s.when_outcomes,
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: s.delegation,
                    convergence: s.convergence,
                    convergence_state: None,
                    map: s.map,
                    map_state: None,
                    state: "waiting_dependencies".into(),
                    task_id: None,
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: None,
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                })
                .collect(),
            attested_permissions: None,
            parent_thread: None,
            communication_project: None,
            notice_sent: false,
            canonical: vec![1],
            created_at: 100,
            updated_at: 100,
        };

        assert_eq!(ready_waiting_steps(&graph), vec!["A"]);
        // A termine : B et C se débloquent en parallèle !
        let a = graph.steps.iter_mut().find(|s| s.step_id == "A").unwrap();
        a.state = "completed".into();
        a.task_id = Some("task-a".into());
        a.result_excerpt = Some("WASM compilé avec succès".into());
        a.factual_summary = Some(json!({"commit": "deadbeef", "files_changed": 3}));
        assert_eq!(ready_waiting_steps(&graph), vec!["B", "C"]);

        // Vérifier l'enrichissement de la consigne de B avec le résultat factuel de A.
        let b = graph.steps.iter().find(|s| s.step_id == "B").unwrap();
        let (enriched, _) = build_enriched_step_task(b, &graph.steps, &graph.blackboard);
        assert!(enriched.contains(
            "Étape `A` : état=completed, task_id=task-a, commit=deadbeef, fichiers_modifies=3"
        ));
        assert!(enriched.contains("WASM compilé avec succès"));
        assert!(enriched.contains("Tests unitaires"));
    }

    #[test]
    fn dag_rejects_cycles_and_unknown_dependencies() {
        let cycle = DelegateGraphRequest {
            request_id: "dag-cycle".into(),
            title: None,
            roadmap_ref: None,
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            on_complete_handoff: None,
            steps: vec![
                sample_step("A", &["B"], "step A"),
                sample_step("B", &["A"], "step B"),
            ],
            on_approve_land: None,
        };
        let err = validate_and_order_graph(&cycle).unwrap_err();
        assert_eq!(err.0, "graph_cycle_detected");

        let unknown = DelegateGraphRequest {
            request_id: "dag-unknown".into(),
            title: None,
            roadmap_ref: None,
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            on_complete_handoff: None,
            steps: vec![sample_step("A", &["Z"], "step A")],
            on_approve_land: None,
        };
        let err = validate_and_order_graph(&unknown).unwrap_err();
        assert_eq!(err.0, "graph_invalid");
    }

    #[test]
    fn failure_propagation_stop_dependents_vs_cancel_graph() {
        let mk = |policy: GraphFailurePolicy| NativeGraphRecord {
            graph_id: "graph-fail".into(),
            owner: "owner-1".into(),
            owner_instance: "inst-1".into(),
            request_id: "req-fail".into(),
            title: None,
            roadmap_ref: None,
            bridget_build_id: String::new(),
            on_failure: policy,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            budget_usage: NativeGraphBudgetUsage::default(),
            on_complete_handoff: None,
            handoff_receipt: None,
            on_approve_land: None,
            land_receipt: None,
            blackboard: BTreeMap::new(),
            state: "running".into(),
            topological_order: vec!["A".into(), "B".into(), "C".into(), "X".into()],
            steps: vec![
                NativeGraphStepRecord {
                    step_id: "A".into(),
                    depends_on: vec![],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: true,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: sample_auto("A"),
                    convergence: None,
                    convergence_state: None,
                    map: None,
                    map_state: None,
                    state: "failed".into(),
                    task_id: Some("t-a".into()),
                    error: Some("boom".into()),
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: Some(1),
                    finished_at: Some(2),
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
                NativeGraphStepRecord {
                    step_id: "B".into(),
                    depends_on: vec!["A".into()],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: true,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: sample_auto("B"),
                    convergence: None,
                    convergence_state: None,
                    map: None,
                    map_state: None,
                    state: "waiting_dependencies".into(),
                    task_id: None,
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: None,
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
                NativeGraphStepRecord {
                    step_id: "C".into(),
                    depends_on: vec!["B".into()],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: true,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: sample_auto("C"),
                    convergence: None,
                    convergence_state: None,
                    map: None,
                    map_state: None,
                    state: "waiting_dependencies".into(),
                    task_id: None,
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: None,
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
                NativeGraphStepRecord {
                    step_id: "X".into(),
                    depends_on: vec![],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: true,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: sample_auto("X"),
                    convergence: None,
                    convergence_state: None,
                    map: None,
                    map_state: None,
                    state: "running".into(),
                    task_id: Some("t-x".into()),
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: Some(1),
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
            ],
            attested_permissions: None,
            parent_thread: None,
            communication_project: None,
            notice_sent: false,
            canonical: vec![1],
            created_at: 1,
            updated_at: 1,
        };

        // StopDependents : B et C passent skipped_dependency_failed, X continue !
        let mut g1 = mk(GraphFailurePolicy::StopDependents);
        let cancelled = propagate_graph_state(&mut g1, 10);
        assert!(cancelled.is_empty());
        assert_eq!(g1.steps[1].state, "skipped_dependency_failed");
        assert_eq!(g1.steps[2].state, "skipped_dependency_failed");
        assert_eq!(g1.steps[3].state, "running");
        assert_eq!(g1.state, "running");

        // CancelGraph : X est demandé en annulation, B et C passent cancelled !
        let mut g2 = mk(GraphFailurePolicy::CancelGraph);
        let cancelled = propagate_graph_state(&mut g2, 10);
        assert_eq!(cancelled, vec!["t-x"]);
        assert_eq!(g2.steps[1].state, "cancelled");
        assert_eq!(g2.steps[2].state, "cancelled");
    }

    #[test]
    fn sqlite_graph_store_roundtrip_and_notice_suppression() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-graph-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store = DelegationStore::open(&dir.join("bridget.db")).unwrap();
        let rec = NativeGraphRecord {
            graph_id: "graph-sql-1".into(),
            owner: "agent-a".into(),
            owner_instance: "inst-a".into(),
            request_id: "req-sql-1".into(),
            title: Some("Pipeline".into()),
            roadmap_ref: None,
            bridget_build_id: String::new(),
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            budget_usage: NativeGraphBudgetUsage::default(),
            on_complete_handoff: None,
            handoff_receipt: None,
            on_approve_land: None,
            land_receipt: None,
            blackboard: BTreeMap::new(),
            state: "running".into(),
            topological_order: vec!["A".into()],
            steps: vec![],
            attested_permissions: None,
            parent_thread: None,
            communication_project: None,
            notice_sent: false,
            canonical: b"{\"a\":1}".to_vec(),
            created_at: 10,
            updated_at: 10,
        };
        store.test_connection().execute(
            "INSERT INTO convergence_metrics_raw(graph_id,step_id,finished_at,verifier_model,first_verifier_engine,first_verifier_model,first_approved)
             VALUES ('first','s',20,'B','engine','A',0),('unknown','s',20,'B',NULL,NULL,NULL)", [],
        ).unwrap();
        assert_eq!(
            store.verifier_first_pass_samples(10).unwrap(),
            vec![("engine".into(), "A".into(), false)]
        );
        store.save_graph(&rec).unwrap();
        let loaded = store.get_graph("graph-sql-1").unwrap().unwrap();
        assert_eq!(loaded.title.as_deref(), Some("Pipeline"));
        let by_req = store
            .graph_by_owner_request("agent-a", "req-sql-1")
            .unwrap()
            .unwrap();
        assert_eq!(by_req.graph_id, "graph-sql-1");
        assert_eq!(store.active_graphs().unwrap().len(), 1);

        let mut closed = rec.clone();
        closed.state = "completed".into();
        store.save_graph(&closed).unwrap();
        assert_eq!(store.active_graphs().unwrap().len(), 1);
        closed.notice_sent = true;
        store.save_graph(&closed).unwrap();
        assert!(store.active_graphs().unwrap().is_empty());
        store.save_graph(&rec).unwrap();

        store
            .test_connection()
            .execute(
                "UPDATE native_delegation_graphs SET payload='malformed'",
                [],
            )
            .unwrap();
        assert!(store.active_graphs().unwrap().is_empty());
        assert_eq!(store.unreadable_graphs.get(), 1);
        store.save_graph(&rec).unwrap();
        assert_eq!(store.active_graphs().unwrap().len(), 1);
        assert_eq!(store.unreadable_graphs.get(), 0);
        assert!(!store.graph_suppresses_step_notice("task-42").unwrap());
        store
            .bind_graph_step_task("task-42", "graph-sql-1", "A", true)
            .unwrap();
        assert!(store.graph_suppresses_step_notice("task-42").unwrap());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn convergence_validation_bounds_and_verdict_parser() {
        let mut bad = sample_step("B", &[], "impl");
        bad.convergence = Some(GraphConvergenceLoop {
            verify: sample_auto("review"),
            max_iterations: 1,
            stop_on_stagnation: true,
            gate: None,
            escalation: None,
            different_provider: false,
            pre_verify: None,
        });
        let req = DelegateGraphRequest {
            request_id: "conv-bad-min".into(),
            title: None,
            roadmap_ref: None,
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            on_complete_handoff: None,
            steps: vec![bad],
            on_approve_land: None,
        };
        assert_eq!(
            validate_and_order_graph(&req).unwrap_err().0,
            "graph_invalid"
        );

        // Verdict approve en ligne autonome et sous bloc markdown json.
        assert_eq!(
            parse_convergence_verdict(
                "Analyse OK.\n{\"verdict\":\"approve\",\"reason\":\"tests verts\"}"
            ),
            ParsedVerdict::Approve {
                reason: "tests verts".into()
            }
        );
        let fenced = "Revue complète.\n```json\n{\"verdict\":\"revise\",\"reason\":\"cas limite\",\"blocking_points\":[\"Ajouter test nil\",\"Fixer clippy\"]}\n```\n";
        let ParsedVerdict::Revise {
            reason,
            blocking_points,
            fingerprint: fp1,
        } = parse_convergence_verdict(fenced)
        else {
            panic!("revise attendu");
        };
        assert_eq!(reason, "cas limite");
        assert_eq!(blocking_points.len(), 2);
        // Même motifs dans un autre ordre + casse/espaces -> même empreinte de stagnation.
        let ParsedVerdict::Revise {
            fingerprint: fp2, ..
        } = parse_convergence_verdict(
            "{\"verdict\":\"revise\",\"reason\":\"autre\",\"blocking_points\":[\"  fixer   clippy \",\"AJOUTER TEST NIL\"]}",
        )
        else {
            panic!("revise attendu");
        };
        assert_eq!(fp1, fp2);

        // Escalate et fail-closed sur texte libre sans JSON fermé.
        assert_eq!(
            parse_convergence_verdict(
                "{\"verdict\":\"escalate\",\"reason\":\"arbitrage produit requis\"}"
            ),
            ParsedVerdict::Escalate {
                reason: "arbitrage produit requis".into()
            }
        );
        assert_eq!(
            parse_convergence_verdict("Tout semble APPROUVE mais sans objet JSON fermé."),
            ParsedVerdict::Unparseable
        );
        assert_eq!(
            parse_convergence_verdict("{\"verdict\":\"unknown\",\"reason\":\"x\"}"),
            ParsedVerdict::Unparseable
        );

        // Clé d'itération toujours <= 128 octets même avec longs identifiants.
        let long_req = "r".repeat(120);
        let long_step = "s".repeat(60);
        let derived = convergence_step_request_id(&long_req, &long_step, 0, 3, "verify");
        assert!(derived.len() <= 128, "len={}", derived.len());
        let derived_t1 = convergence_step_request_id(&long_req, &long_step, 1, 3, "verify");
        assert!(derived_t1.len() <= 128, "len={}", derived_t1.len());
        assert_ne!(derived, derived_t1);
    }

    fn mk_test_iter(
        iteration: u8,
        tier: u8,
        producer_task_id: &str,
        producer_round: u32,
        producer_commit: Option<String>,
        verifier_task_id: Option<&str>,
    ) -> NativeGraphConvergenceIteration {
        NativeGraphConvergenceIteration {
            iteration,
            tier,
            producer_task_id: Some(producer_task_id.into()),
            producer_round,
            producer_commit,
            producer_engine: None,
            producer_model: None,
            gate_passed: None,
            gate_exit_code: None,
            gate_timed_out: false,
            gate_duration_ms: None,
            gate_output_excerpt: None,
            verifier_task_id: verifier_task_id.map(str::to_string),
            verifier_engine: None,
            verifier_model: None,
            verifier_orthogonal: None,
            verdict: None,
            reason: None,
            blocking_points: Vec::new(),
            blocking_fingerprint: None,
            started_at: Some(10),
            finished_at: None,
        }
    }

    fn review_step(max_iterations: u8, stop_on_stagnation: bool) -> NativeGraphStepRecord {
        NativeGraphStepRecord {
            step_id: "build-review".into(),
            depends_on: vec![],
            base_from_step: None,
            origin_base_commit: None,
            pass_dependency_results: true,
            when: GraphStepCondition::AllSucceeded,
            when_outcomes: Vec::new(),
            model_tier: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            blackboard_reads: Vec::new(),
            blackboard_writes: Vec::new(),
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            metrics_recorded: false,
            delegation: sample_auto("impl"),
            convergence: Some(GraphConvergenceLoop {
                verify: sample_auto("review"),
                max_iterations,
                stop_on_stagnation,
                gate: None,
                escalation: None,
                different_provider: false,
                pre_verify: None,
            }),
            convergence_state: Some(NativeGraphConvergenceState {
                current_iteration: 1,
                max_iterations,
                total_max_iterations: max_iterations,
                stop_on_stagnation,
                phase: "verifying".into(),
                escalation_tier: 0,
                tier_escalated: false,
                escalated_from_reason: None,
                producer_task_id: Some("prod-1".into()),
                prior_producer_task_ids: Vec::new(),
                producer_expected_round: 1,
                verifier_task_id: Some("ver-1".into()),
                last_producer_commit: Some("a".repeat(40)),
                last_blocking_fingerprint: None,
                seen_commits: vec!["a".repeat(40)],
                seen_blocking_fingerprints: Vec::new(),
                gate_runs: 0,
                gate_failures: 0,
                gate_saved_verifier_calls: 0,
                stagnation_saved_iterations: 0,
                metrics_recorded: false,
                outcome: None,
                iterations: vec![mk_test_iter(
                    1,
                    0,
                    "prod-1",
                    1,
                    Some("a".repeat(40)),
                    Some("ver-1"),
                )],
                escalation_candidates: Vec::new(),
                winning_candidate_id: None,
                candidates_cancelled: 0,
                verifier_start_retries: 0,
                verifier_capacity_waits: 0,
                verifier_retry_after: None,
                verifier_exhausted_families: Vec::new(),
                gate_transient_retries: 0,
                gate_retry_after: None,
                pre_verify_completed_iteration: 0,
                pre_verify_active: false,
            }),
            map: None,
            map_state: None,
            state: "running".into(),
            task_id: Some("ver-1".into()),
            error: None,
            error_detail: None,
            result_excerpt: Some("code prêt".into()),
            factual_summary: Some(json!({"commit": "a".repeat(40), "files_changed": 2})),
            started_at: Some(10),
            finished_at: None,
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
        }
    }

    #[test]
    fn review_bounds_and_preflight_inheritance() {
        let mut step = sample_step("x", &[], "impl");
        step.pin = Some(bridget_transport::protocol::DelegationPin {
            model: None,
            engine: None,
            machine_id: Some("remote".into()),
            strict: true,
            reason: "machine de production".into(),
        });
        assert_eq!(
            effective_producer(&step).pin.unwrap().machine_id.as_deref(),
            Some("remote")
        );
        let long = "é".repeat(MAX_TASK_BYTES / 2);
        let review = build_verifier_task(&review_step(3, true), &sample_auto(&long), 1, 3);
        assert!(review.len() <= MAX_TASK_BYTES && review.contains("Consigne partielle"));
        let revision =
            build_producer_revision_task("x", 0, 2, 3, "missing-test", &[], &long, true, false);
        assert!(revision.len() <= MAX_TASK_BYTES && revision.contains("missing-test"));
    }

    #[test]
    fn first_producer_receives_all_checks_without_dependencies() {
        let mut step = review_step(3, true);
        step.owned_paths = vec!["src/allowed".into()];
        let conv = step.convergence.as_mut().unwrap();
        conv.verify.task = format!("{}fin-du-contrôle", "é".repeat(2200));
        conv.gate = Some(GraphDeterministicGate {
            argv: vec!["make".into(), "test".into()],
            timeout_secs: 60,
        });
        let (body, reads) = build_enriched_step_task(&step, &[], &BTreeMap::new());
        assert_eq!(reads, 0);
        assert_eq!(step_usage_ids(&step), BTreeSet::from(["prod-1", "ver-1"]));
        assert!(body.contains(r#"["make","test"]"#));
        assert!(body.contains("fin-du-contrôle"));
        assert!(body.contains("src/allowed"));
        step.convergence.as_mut().unwrap().verify.task = "é".repeat(MAX_TASK_BYTES / 2);
        let body = build_enriched_step_task(&step, &[], &BTreeMap::new()).0;
        assert!(body.len() <= MAX_TASK_BYTES && body.contains("Critères incomplets"));
        step.convergence = None;
        assert_eq!(
            build_enriched_step_task(&step, &[], &BTreeMap::new()).0,
            "impl"
        );
    }

    #[test]
    fn convergence_state_machine_revise_approve_stagnation_escalate_and_max_rounds() {
        let mk_step = review_step;
        // 1) Nominal 2 tours : tour 1 revise -> tour 2 approve -> completed + task_id producteur.
        let mut step = mk_step(3, true);
        let v1 = parse_convergence_verdict(
            "{\"verdict\":\"revise\",\"reason\":\"manque test\",\"blocking_points\":[\"test_edge\"]}",
        );
        apply_verifier_verdict(&mut step, v1, 20);
        assert_eq!(step.state, "running");
        assert_eq!(
            step.convergence_state.as_ref().unwrap().current_iteration,
            2
        );
        assert_eq!(
            step.convergence_state.as_ref().unwrap().phase,
            "pending_produce"
        );
        // Simuler tour 2 terminé et vérifié -> approve.
        step.convergence_state.as_mut().unwrap().phase = "verifying".into();
        step.convergence_state
            .as_mut()
            .unwrap()
            .iterations
            .push(mk_test_iter(
                2,
                0,
                "prod-1",
                2,
                Some("b".repeat(40)),
                Some("ver-2"),
            ));
        apply_verifier_verdict(
            &mut step,
            ParsedVerdict::Approve {
                reason: "conforme".into(),
            },
            30,
        );
        assert_eq!(step.state, "completed");
        assert_eq!(step.task_id.as_deref(), Some("prod-1"));
        assert_eq!(
            step.convergence_state.as_ref().unwrap().outcome.as_deref(),
            Some("approved")
        );

        // Un défaut reformulé doit rester bloquant.
        let second_pass = |points: &str| {
            let mut st = mk_step(4, true);
            apply_verifier_verdict(
                &mut st,
                parse_convergence_verdict(
                    "{\"verdict\":\"revise\",\"reason\":\"calcul\",\"blocking_points\":[\"erreur de calcul dans la grille des ombres portées\"]}",
                ),
                20,
            );
            st.convergence_state.as_mut().unwrap().phase = "verifying".into();
            st.convergence_state
                .as_mut()
                .unwrap()
                .iterations
                .push(mk_test_iter(
                    2,
                    0,
                    "prod-1",
                    2,
                    Some("d".repeat(40)),
                    Some("ver-2"),
                ));
            apply_verifier_verdict(
                &mut st,
                parse_convergence_verdict(&format!(
                    "{{\"verdict\":\"revise\",\"reason\":\"suite\",\"blocking_points\":[\"{points}\"]}}"
                )),
                30,
            );
            st
        };
        let revised = second_pass("les valeurs projetées demeurent incorrectes");
        assert_eq!(revised.state, "running");
        let last = revised
            .convergence_state
            .as_ref()
            .unwrap()
            .iterations
            .last()
            .unwrap();
        assert_eq!(last.verdict.as_deref(), Some("revise"));
        let regression = second_pass("Régression : le menu principal ne s'ouvre plus du tout");
        assert_eq!(regression.state, "running");
        let still = second_pass("la grille des ombres portées garde une erreur de calcul");
        assert_eq!(
            still.state, "running",
            "un point déjà signalé reste bloquant"
        );

        // 2) Stagnation sur mêmes blocking_points dès le tour 2 (avant max_iterations=4).
        let mut stag = mk_step(4, true);
        let same_revise = parse_convergence_verdict(
            "{\"verdict\":\"revise\",\"reason\":\"toujours cassé\",\"blocking_points\":[\"erreur X\"]}",
        );
        apply_verifier_verdict(&mut stag, same_revise.clone(), 20);
        assert_eq!(
            stag.convergence_state.as_ref().unwrap().current_iteration,
            2
        );
        stag.convergence_state.as_mut().unwrap().phase = "verifying".into();
        stag.convergence_state
            .as_mut()
            .unwrap()
            .iterations
            .push(mk_test_iter(
                2,
                0,
                "prod-1",
                2,
                Some("c".repeat(40)),
                Some("ver-2"),
            ));
        apply_verifier_verdict(&mut stag, same_revise, 30);
        assert_eq!(stag.state, "failed");
        assert_eq!(
            stag.convergence_state.as_ref().unwrap().outcome.as_deref(),
            Some("stagnated")
        );
        assert!(
            stag.error
                .as_deref()
                .unwrap()
                .contains("convergence_stagnated")
        );

        // 3) Escalade immédiate au tour 1.
        let mut esc = mk_step(3, true);
        apply_verifier_verdict(
            &mut esc,
            ParsedVerdict::Escalate {
                reason: "spec ambiguë".into(),
            },
            20,
        );
        assert_eq!(esc.state, "failed");
        assert_eq!(
            esc.convergence_state.as_ref().unwrap().outcome.as_deref(),
            Some("escalated")
        );
        assert!(
            esc.error
                .as_deref()
                .unwrap()
                .contains("convergence_escalated")
        );

        // 4) Plafond max_iterations=2 avec motifs distincts -> max_iterations_reached.
        let mut capped = mk_step(2, true);
        apply_verifier_verdict(
            &mut capped,
            parse_convergence_verdict(
                "{\"verdict\":\"revise\",\"reason\":\"pb 1\",\"blocking_points\":[\"a\"]}",
            ),
            20,
        );
        assert_eq!(capped.state, "running");
        capped.convergence_state.as_mut().unwrap().phase = "verifying".into();
        apply_verifier_verdict(
            &mut capped,
            parse_convergence_verdict(
                "{\"verdict\":\"revise\",\"reason\":\"pb 2\",\"blocking_points\":[\"b\"]}",
            ),
            30,
        );
        assert_eq!(capped.state, "failed");
        assert_eq!(
            capped
                .convergence_state
                .as_ref()
                .unwrap()
                .outcome
                .as_deref(),
            Some("max_iterations_reached")
        );

        // 5) Verdict illisible -> fail-closed verdict_unparseable.
        let mut bad = mk_step(3, true);
        apply_verifier_verdict(&mut bad, ParsedVerdict::Unparseable, 20);
        assert_eq!(bad.state, "failed");
        assert_eq!(
            bad.convergence_state.as_ref().unwrap().outcome.as_deref(),
            Some("verdict_unparseable")
        );

        // 6) DAG A -> B(convergence) -> D : D attend l'approbation de B et est sauté sur stagnation.
        let mut dag_ok = NativeGraphRecord {
            graph_id: "g-conv-dag".into(),
            request_id: "r-conv-dag".into(),
            owner: "owner".into(),
            owner_instance: "inst".into(),
            parent_thread: None,
            communication_project: None,
            attested_permissions: None,
            title: Some("A->B(conv)->D".into()),
            roadmap_ref: None,
            bridget_build_id: String::new(),
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            budget_usage: NativeGraphBudgetUsage::default(),
            on_complete_handoff: None,
            handoff_receipt: None,
            on_approve_land: None,
            land_receipt: None,
            blackboard: BTreeMap::new(),
            state: "running".into(),
            topological_order: vec!["A".into(), "B".into(), "D".into()],
            steps: vec![
                NativeGraphStepRecord {
                    step_id: "A".into(),
                    depends_on: vec![],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: true,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: sample_auto("prep"),
                    convergence: None,
                    convergence_state: None,
                    map: None,
                    map_state: None,
                    state: "completed".into(),
                    task_id: Some("t-a".into()),
                    error: None,
                    error_detail: None,
                    result_excerpt: Some("prep ok".into()),
                    factual_summary: None,
                    started_at: Some(1),
                    finished_at: Some(5),
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
                {
                    let mut b = mk_step(3, true);
                    b.step_id = "B".into();
                    b.depends_on = vec!["A".into()];
                    b
                },
                NativeGraphStepRecord {
                    step_id: "D".into(),
                    depends_on: vec!["B".into()],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: true,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: sample_auto("deploy"),
                    convergence: None,
                    convergence_state: None,
                    map: None,
                    map_state: None,
                    state: "waiting_dependencies".into(),
                    task_id: None,
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: None,
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
            ],
            canonical: vec![1],
            notice_sent: false,
            created_at: 1,
            updated_at: 10,
        };
        assert!(ready_waiting_steps(&dag_ok).is_empty());
        apply_verifier_verdict(
            &mut dag_ok.steps[1],
            ParsedVerdict::Approve {
                reason: "ok".into(),
            },
            25,
        );
        assert_eq!(ready_waiting_steps(&dag_ok), vec!["D"]);

        // 7) on_failure=cancel_graph annule producteur ET vérificateur d'une étape en phase verifying.
        let mut dag_cancel = dag_ok;
        dag_cancel.on_failure = GraphFailurePolicy::CancelGraph;
        dag_cancel.steps[0].state = "failed".into();
        dag_cancel.steps[1] = mk_step(3, true);
        dag_cancel.steps[1].step_id = "B".into();
        let to_cancel = propagate_graph_state(&mut dag_cancel, 40);
        assert!(to_cancel.contains(&"ver-1".to_string()));
        assert!(to_cancel.contains(&"prod-1".to_string()));
        assert_eq!(dag_cancel.steps[2].state, "cancelled");

        // 8) Stagnation #1 : même commit produit au tour 2 -> arrêt immédiat avant vérificateur.
        let mut commit_stag = mk_step(4, true);
        let cs = commit_stag.convergence_state.as_mut().unwrap();
        cs.current_iteration = 2;
        cs.phase = "producing".into();
        cs.last_producer_commit = Some("a".repeat(40));
        apply_producer_iteration_result(
            &mut commit_stag,
            2,
            Some("a".repeat(40)),
            Some("inchangé".into()),
            json!({"commit": "a".repeat(40)}),
            50,
        );
        assert_eq!(commit_stag.state, "failed");
        assert_eq!(
            commit_stag
                .convergence_state
                .as_ref()
                .unwrap()
                .outcome
                .as_deref(),
            Some("stagnated")
        );
        assert!(
            commit_stag
                .error
                .as_deref()
                .unwrap()
                .contains("commit identique")
        );
    }

    #[test]
    fn spec314_gate_escalation_anti_oscillation_and_fallback_branches() {
        use crate::deterministic_gate::GateExecOutput;

        let mk_conv_step = |gate: Option<GraphDeterministicGate>,
                            escalation: Option<GraphConvergenceEscalation>,
                            max_iterations: u8| NativeGraphStepRecord {
            step_id: "impl".into(),
            depends_on: vec![],
            base_from_step: None,
            origin_base_commit: None,
            pass_dependency_results: true,
            when: GraphStepCondition::AllSucceeded,
            when_outcomes: Vec::new(),
            model_tier: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            blackboard_reads: Vec::new(),
            blackboard_writes: Vec::new(),
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            metrics_recorded: false,
            delegation: sample_auto("impl"),
            convergence: Some(GraphConvergenceLoop {
                verify: sample_auto("review"),
                max_iterations,
                stop_on_stagnation: true,
                gate,
                escalation,
                different_provider: true,
                pre_verify: None,
            }),
            convergence_state: Some(NativeGraphConvergenceState {
                current_iteration: 1,
                max_iterations,
                total_max_iterations: max_iterations,
                stop_on_stagnation: true,
                phase: "producing".into(),
                escalation_tier: 0,
                tier_escalated: false,
                escalated_from_reason: None,
                producer_task_id: Some("prod-t0".into()),
                prior_producer_task_ids: Vec::new(),
                producer_expected_round: 1,
                verifier_task_id: None,
                last_producer_commit: None,
                last_blocking_fingerprint: None,
                seen_commits: Vec::new(),
                seen_blocking_fingerprints: Vec::new(),
                gate_runs: 0,
                gate_failures: 0,
                gate_saved_verifier_calls: 0,
                stagnation_saved_iterations: 0,
                metrics_recorded: false,
                outcome: None,
                iterations: vec![mk_test_iter(1, 0, "prod-t0", 1, None, None)],
                escalation_candidates: Vec::new(),
                winning_candidate_id: None,
                candidates_cancelled: 0,
                verifier_start_retries: 0,
                verifier_capacity_waits: 0,
                verifier_retry_after: None,
                verifier_exhausted_families: Vec::new(),
                gate_transient_retries: 0,
                gate_retry_after: None,
                pre_verify_completed_iteration: 0,
                pre_verify_active: false,
            }),
            map: None,
            map_state: None,
            state: "running".into(),
            task_id: Some("prod-t0".into()),
            error: None,
            error_detail: None,
            result_excerpt: None,
            factual_summary: None,
            started_at: Some(10),
            finished_at: None,
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
        };

        // 1) Porte déterministe : échec tour 1 (0 appel vérificateur) -> reprise -> réussite tour 2 -> pending_verify.
        let gate_cfg = GraphDeterministicGate {
            argv: vec!["cargo".into(), "test".into()],
            timeout_secs: 60,
        };
        let mut s = mk_conv_step(Some(gate_cfg.clone()), None, 3);
        apply_producer_iteration_result(
            &mut s,
            1,
            Some("1".repeat(40)),
            Some("v1".into()),
            json!({"commit": "1".repeat(40)}),
            20,
        );
        assert_eq!(s.convergence_state.as_ref().unwrap().phase, "pending_gate");
        apply_gate_result(
            &mut s,
            GateExecOutput {
                passed: false,
                exit_code: Some(101),
                timed_out: false,
                duration_ms: 420,
                output_excerpt: "test foo FAILED in 0.42s".into(),
                unavailable_reason: None,
            },
            21,
        );
        let cs = s.convergence_state.as_ref().unwrap();
        assert_eq!(cs.phase, "pending_produce");
        assert_eq!(cs.current_iteration, 2);
        assert_eq!(cs.gate_runs, 1);
        assert_eq!(cs.gate_failures, 1);
        assert_eq!(cs.gate_saved_verifier_calls, 1);
        // Tour 2 : nouveau commit -> porte verte -> pending_verify.
        s.convergence_state.as_mut().unwrap().phase = "producing".into();
        s.convergence_state
            .as_mut()
            .unwrap()
            .iterations
            .push(mk_test_iter(2, 0, "prod-t0", 2, None, None));
        apply_producer_iteration_result(
            &mut s,
            2,
            Some("2".repeat(40)),
            Some("v2".into()),
            json!({"commit": "2".repeat(40)}),
            35,
        );
        assert_eq!(s.convergence_state.as_ref().unwrap().phase, "pending_gate");
        apply_gate_result(
            &mut s,
            GateExecOutput {
                passed: true,
                exit_code: Some(0),
                timed_out: false,
                duration_ms: 310,
                output_excerpt: "ok".into(),
                unavailable_reason: None,
            },
            36,
        );
        assert_eq!(
            s.convergence_state.as_ref().unwrap().phase,
            "pending_verify"
        );
        assert_eq!(s.convergence_state.as_ref().unwrap().gate_runs, 2);
        assert_eq!(s.convergence_state.as_ref().unwrap().gate_failures, 1);

        // 2) Porte indisponible (fail-closed) -> outcome = gate_unavailable.
        let mut s_unavail = mk_conv_step(Some(gate_cfg.clone()), None, 3);
        apply_producer_iteration_result(&mut s_unavail, 1, None, None, json!({}), 20);
        assert_eq!(s_unavail.state, "failed");
        assert_eq!(
            s_unavail
                .convergence_state
                .as_ref()
                .unwrap()
                .outcome
                .as_deref(),
            Some("gate_unavailable")
        );

        // 3) Anti-oscillation A -> B -> A + Escalade palier 0 -> palier 1 + borne dure.
        let esc_cfg = GraphConvergenceEscalation {
            engine: Some("claude".into()),
            model: Some("claude-opus-4-6".into()),
            effort: Some("high".into()),
            machine_id: None,
            extra_iterations: 2,
            on_stagnation: true,
            on_max_iterations: true,
            candidates: 1,
        };
        let mut osc = mk_conv_step(None, Some(esc_cfg.clone()), 4);
        // Tour 1 : commit A -> revise fp1
        apply_producer_iteration_result(&mut osc, 1, Some("a".repeat(40)), None, json!({}), 15);
        osc.convergence_state.as_mut().unwrap().phase = "verifying".into();
        apply_verifier_verdict(
            &mut osc,
            parse_convergence_verdict(
                "{\"verdict\":\"revise\",\"reason\":\"r1\",\"blocking_points\":[\"p1\"]}",
            ),
            20,
        );
        // Tour 2 : commit B -> revise fp2
        osc.convergence_state.as_mut().unwrap().phase = "producing".into();
        apply_producer_iteration_result(&mut osc, 2, Some("b".repeat(40)), None, json!({}), 25);
        osc.convergence_state.as_mut().unwrap().phase = "verifying".into();
        apply_verifier_verdict(
            &mut osc,
            parse_convergence_verdict(
                "{\"verdict\":\"revise\",\"reason\":\"r2\",\"blocking_points\":[\"p2\"]}",
            ),
            30,
        );
        // Tour 3 : retour au commit A (oscillation A->B->A) -> déclenche escalade palier 1 !
        osc.convergence_state.as_mut().unwrap().phase = "producing".into();
        apply_producer_iteration_result(&mut osc, 3, Some("a".repeat(40)), None, json!({}), 35);
        assert_eq!(osc.state, "running");
        let cs_osc = osc.convergence_state.as_ref().unwrap();
        assert_eq!(cs_osc.escalation_tier, 1);
        assert!(cs_osc.tier_escalated);
        assert_eq!(cs_osc.max_iterations, 6);
        assert_eq!(cs_osc.current_iteration, 4);
        assert!(cs_osc.producer_task_id.is_none());
        assert_eq!(cs_osc.prior_producer_task_ids, vec!["prod-t0".to_string()]);
        assert!(cs_osc.seen_commits.is_empty());
        assert_eq!(cs_osc.phase, "pending_produce");

        // 4) Verdict verifier == "escalate" court-circuite TOUJOURS l'escalade de modèle !
        let mut v_esc = mk_conv_step(None, Some(esc_cfg), 3);
        v_esc.convergence_state.as_mut().unwrap().phase = "verifying".into();
        apply_verifier_verdict(
            &mut v_esc,
            ParsedVerdict::Escalate {
                reason: "décision métier".into(),
            },
            40,
        );
        assert_eq!(v_esc.state, "failed");
        assert!(!v_esc.convergence_state.as_ref().unwrap().tier_escalated);
        assert_eq!(
            v_esc.convergence_state.as_ref().unwrap().outcome.as_deref(),
            Some("escalated")
        );

        // 5) Validation DAG : cancel_graph + fallback interdit ; cancelled interdit dans when_outcomes.
        let mut fb_step = sample_step("B_repli", &["A"], "plan B");
        fb_step.when = GraphStepCondition::OnOutcome;
        fb_step.when_outcomes = vec!["stagnated".into()];
        let bad_cancel_req = DelegateGraphRequest {
            request_id: "r-fb-cancel".into(),
            title: None,
            roadmap_ref: None,
            on_failure: GraphFailurePolicy::CancelGraph,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            on_complete_handoff: None,
            steps: vec![sample_step("A", &[], "plan A"), fb_step.clone()],
            on_approve_land: None,
        };
        assert_eq!(
            validate_and_order_graph(&bad_cancel_req).unwrap_err().0,
            "graph_invalid"
        );
        let mut bad_cancelled = fb_step.clone();
        bad_cancelled.when_outcomes = vec!["cancelled".into()];
        let bad_cancelled_req = DelegateGraphRequest {
            request_id: "r-fb-cancelled".into(),
            title: None,
            roadmap_ref: None,
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            on_complete_handoff: None,
            steps: vec![sample_step("A", &[], "plan A"), bad_cancelled],
            on_approve_land: None,
        };
        assert_eq!(
            validate_and_order_graph(&bad_cancelled_req).unwrap_err().0,
            "graph_invalid"
        );

        // 6) Exécution conditionnelle : nominal (A réussit) -> B_repli et son aval C sautés -> graphe completed !
        let mk_fb_graph = |a_state: &str, a_outcome: Option<&str>| NativeGraphRecord {
            graph_id: "g-fb".into(),
            request_id: "r-fb".into(),
            owner: "o".into(),
            owner_instance: "i".into(),
            parent_thread: None,
            communication_project: Some(bridget_transport::protocol::CommunicationProject {
                host: "local".into(),
                root: "bridget".into(),
            }),
            attested_permissions: None,
            title: None,
            roadmap_ref: None,
            bridget_build_id: String::new(),
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            budget_usage: NativeGraphBudgetUsage::default(),
            on_complete_handoff: None,
            handoff_receipt: None,
            on_approve_land: None,
            land_receipt: None,
            blackboard: BTreeMap::new(),
            state: "running".into(),
            topological_order: vec!["A".into(), "B_repli".into(), "C_post_repli".into()],
            steps: vec![
                NativeGraphStepRecord {
                    step_id: "A".into(),
                    depends_on: vec![],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: true,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: sample_auto("plan A"),
                    convergence: None,
                    convergence_state: a_outcome.map(|o| NativeGraphConvergenceState {
                        current_iteration: 2,
                        max_iterations: 2,
                        total_max_iterations: 2,
                        stop_on_stagnation: true,
                        phase: "done".into(),
                        escalation_tier: 0,
                        tier_escalated: false,
                        escalated_from_reason: None,
                        producer_task_id: None,
                        prior_producer_task_ids: Vec::new(),
                        producer_expected_round: 1,
                        verifier_task_id: None,
                        last_producer_commit: None,
                        last_blocking_fingerprint: None,
                        seen_commits: Vec::new(),
                        seen_blocking_fingerprints: Vec::new(),
                        gate_runs: 0,
                        gate_failures: 0,
                        gate_saved_verifier_calls: 0,
                        stagnation_saved_iterations: 0,
                        metrics_recorded: false,
                        outcome: Some(o.into()),
                        iterations: Vec::new(),
                        escalation_candidates: Vec::new(),
                        winning_candidate_id: None,
                        candidates_cancelled: 0,
                        verifier_start_retries: 0,
                        verifier_capacity_waits: 0,
                        verifier_retry_after: None,
                        verifier_exhausted_families: Vec::new(),
                        gate_transient_retries: 0,
                        gate_retry_after: None,
                        pre_verify_completed_iteration: 0,
                        pre_verify_active: false,
                    }),
                    map: None,
                    map_state: None,
                    state: a_state.into(),
                    task_id: Some("t-a".into()),
                    error: (a_state == "failed").then(|| "stagnation".into()),
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: Some(1),
                    finished_at: Some(5),
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
                NativeGraphStepRecord {
                    step_id: "B_repli".into(),
                    depends_on: vec!["A".into()],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: true,
                    when: GraphStepCondition::OnOutcome,
                    when_outcomes: vec!["stagnated".into()],
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: sample_auto("plan B"),
                    convergence: None,
                    convergence_state: None,
                    map: None,
                    map_state: None,
                    state: "waiting_dependencies".into(),
                    task_id: None,
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: None,
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
                NativeGraphStepRecord {
                    step_id: "C_post_repli".into(),
                    depends_on: vec!["B_repli".into()],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: true,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: sample_auto("post repli"),
                    convergence: None,
                    convergence_state: None,
                    map: None,
                    map_state: None,
                    state: "waiting_dependencies".into(),
                    task_id: None,
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: None,
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
            ],
            canonical: vec![1],
            notice_sent: false,
            created_at: 1,
            updated_at: 5,
        };

        let mut g_nom = mk_fb_graph("completed", None);
        propagate_graph_state(&mut g_nom, 10);
        assert_eq!(g_nom.steps[1].state, "skipped_condition_not_met");
        assert_eq!(g_nom.steps[2].state, "skipped_condition_not_met");
        assert_eq!(g_nom.state, "completed");

        // A échoue sur stagnated -> B_repli devient prêt ! Une fois B_repli + C_post_repli terminés,
        // le graphe termine en partial_failure avec fallback_recovered=true.
        let mut g_fb = mk_fb_graph("failed", Some("stagnated"));
        propagate_graph_state(&mut g_fb, 10);
        assert_eq!(ready_waiting_steps(&g_fb), vec!["B_repli"]);
        let (enriched, _) = build_enriched_step_task(&g_fb.steps[1], &g_fb.steps, &g_fb.blackboard);
        assert!(enriched.contains("outcome=stagnated"));
        assert!(enriched.contains("Erreur : stagnation"));
        // Un résultat amont plus long que l'extrait est signalé comme partiel, avec la marche à suivre.
        g_fb.steps[0].result_excerpt = Some("r".repeat(3000));
        g_fb.steps[0].factual_summary = Some(serde_json::json!({"result_bytes": 9000}));
        let (partial, _) = build_enriched_step_task(&g_fb.steps[1], &g_fb.steps, &g_fb.blackboard);
        assert!(
            partial.contains("Extrait partiel : 3000 octets sur 9000"),
            "{partial}"
        );
        assert!(partial.contains("dis-le dans ta réponse finale"));
        // La vue du graphe garde un extrait court.
        let shown = graph_view(&g_fb)["steps"][0]["result_excerpt"]
            .as_str()
            .unwrap()
            .chars()
            .count();
        assert!(shown <= STATUS_EXCERPT_CHARS + 4, "{shown}");
        g_fb.steps[0].result_excerpt = None;
        g_fb.steps[0].factual_summary = None;
        g_fb.steps[1].state = "completed".into();
        g_fb.steps[2].state = "completed".into();
        propagate_graph_state(&mut g_fb, 20);
        assert_eq!(g_fb.state, "partial_failure");
        let view = graph_view(&g_fb);
        assert_eq!(view["fallback_recovered"], true);
        assert_eq!(view["counts"]["fallback_steps_completed"], 1);

        // Annulation humaine de A ne déclenche JAMAIS B_repli (even with AnyFailed).
        let mut g_cancel = mk_fb_graph("cancelled", None);
        g_cancel.steps[1].when = GraphStepCondition::AnyFailed;
        g_cancel.steps[1].when_outcomes.clear();
        propagate_graph_state(&mut g_cancel, 10);
        assert!(ready_waiting_steps(&g_cancel).is_empty());
        assert_eq!(g_cancel.steps[1].state, "skipped_condition_not_met");
        assert_eq!(g_cancel.steps[2].state, "skipped_condition_not_met");
    }

    #[test]
    fn spec314_worktree_auto_pin_and_nested_git_head_commit_extraction() {
        let sha_base = "4ed3cbee959cb27c480c3219a173e184eb721ec9";
        let sha_prod = "84e7d95990efd5ca9c0a732e7f6424d2c2c6f09b";

        // 1) Extraction du commit producteur depuis la vraie structure `factual_summary.git.head_commit`.
        let real_fs = json!({
            "git": {
                "strategy": "worktree",
                "base_commit": sha_base,
                "head_commit": sha_prod,
                "commit_count": 1
            }
        });
        assert_eq!(
            extract_commit_from_factual_summary(&real_fs),
            Some(sha_prod)
        );

        // 2) Auto-épinglage de `workspace.base_ref` quand `worktree` est déclaré sans `base_ref`
        //    (évite `expected_base_commit_mismatch` quand `main` avance pendant le graphe).
        let mut verify_del = sample_auto("review");
        verify_del.expected_base_commit = Some(sha_base.into());
        verify_del.workspace = Some(WorkspaceRequest::Worktree {
            base_ref: None,
            branch: None,
        });
        apply_commit_to_delegation(&mut verify_del, None);
        assert_eq!(
            verify_del.workspace,
            Some(WorkspaceRequest::Worktree {
                base_ref: Some(sha_base.into()),
                branch: None,
            })
        );

        // 3) Quand le producteur fournit `sha_prod`, verify est ré-ancré sur `sha_prod` (SHA + base_ref).
        apply_commit_to_delegation(&mut verify_del, Some(sha_prod));
        assert_eq!(verify_del.expected_base_commit.as_deref(), Some(sha_prod));
        assert_eq!(
            verify_del.workspace,
            Some(WorkspaceRequest::Worktree {
                base_ref: Some(sha_prod.into()),
                branch: None,
            })
        );
    }

    #[test]
    fn spec316_prefixe_stable_budgets_durs_blackboard_et_palier_cout() {
        // 1) Prompt caching : `build_verifier_task` place le bloc invariant strictement en tête.
        let mut step_v = NativeGraphStepRecord {
            step_id: "impl".into(),
            depends_on: vec![],
            base_from_step: None,
            origin_base_commit: None,
            pass_dependency_results: true,
            when: GraphStepCondition::AllSucceeded,
            when_outcomes: Vec::new(),
            model_tier: Some(GraphModelTier::Standard),
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            blackboard_reads: Vec::new(),
            blackboard_writes: vec!["api_contract".into()],
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            metrics_recorded: false,
            delegation: sample_auto("Implémenter l'endpoint /v2"),
            convergence: None,
            convergence_state: None,
            map: None,
            map_state: None,
            state: "running".into(),
            task_id: Some("t1".into()),
            error: None,
            error_detail: None,
            result_excerpt: Some("extrait iter 1".into()),
            factual_summary: None,
            started_at: Some(10),
            finished_at: None,
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
        };
        let mut verify_ro = sample_auto("Vérifier sécurité et tests unitaires");
        verify_ro.posture = Some(SpawnPosture::Discovery);
        let p_ro = build_verifier_task(&step_v, &verify_ro, 1, 3);
        assert!(p_ro.contains("Vérification en lecture seule"));
        assert!(p_ro.contains("n'utilise pas `escalate` pour ce seul motif"));
        let verify = sample_auto("Vérifier sécurité et tests unitaires");
        let p1 = build_verifier_task(&step_v, &verify, 1, 3);
        step_v.result_excerpt = Some("extrait iter 2 complètement différent".into());
        let p2 = build_verifier_task(&step_v, &verify, 2, 3);
        let marker = "\n## Contexte de l'itération courante";
        let head1 = p1.split(marker).next().unwrap();
        let head2 = p2.split(marker).next().unwrap();
        assert_eq!(
            head1, head2,
            "le préfixe invariant doit être bit-à-bit identique entre les itérations"
        );
        assert!(head1.starts_with("## Contrat de verdict fermé"));
        assert!(head1.contains("Vérifier sécurité et tests unitaires"));

        // `build_producer_revision_task` en nouvelle session conserve la consigne initiale en tête.
        let rev_new = build_producer_revision_task(
            "impl",
            1,
            2,
            4,
            "test cassé",
            &["fixer assert".into()],
            "Consigne initiale fixe",
            true,
            false,
        );
        assert!(rev_new.starts_with("## Consigne de cette étape\nConsigne initiale fixe"));

        // 2) Budgets durs : plafond frontière épuisé autorise encore un repli `light` !
        let mut g = NativeGraphRecord {
            graph_id: "g-budget".into(),
            owner: "o".into(),
            owner_instance: "i".into(),
            request_id: "r-budget".into(),
            title: None,
            roadmap_ref: None,
            bridget_build_id: "build316".into(),
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: Some(GraphBudget {
                max_total_rounds: Some(3),
                max_frontier_rounds: Some(1),
                max_duration_secs: Some(600),
            }),
            budget_usage: NativeGraphBudgetUsage::default(),
            on_complete_handoff: None,
            handoff_receipt: None,
            on_approve_land: None,
            land_receipt: None,
            blackboard: BTreeMap::new(),
            state: "running".into(),
            topological_order: vec!["A".into(), "B_light".into()],
            steps: vec![
                step_v.clone(),
                NativeGraphStepRecord {
                    step_id: "B_light".into(),
                    depends_on: vec!["impl".into()],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: false,
                    when: GraphStepCondition::OnOutcome,
                    when_outcomes: vec!["budget_exhausted".into()],
                    model_tier: Some(GraphModelTier::Light),
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: vec!["api_contract".into()],
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: sample_auto("Plan B léger"),
                    convergence: None,
                    convergence_state: None,
                    map: None,
                    map_state: None,
                    state: "waiting_dependencies".into(),
                    task_id: None,
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: None,
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
            ],
            attested_permissions: None,
            parent_thread: None,
            communication_project: None,
            notice_sent: false,
            canonical: vec![1],
            created_at: 1_000,
            updated_at: 1_000,
        };
        assert!(check_graph_budget(&g, true, 1_010).is_ok());
        consume_graph_budget(&mut g, true);
        // 2e appel frontière refusé (`max_frontier_rounds = 1`)...
        assert_eq!(
            check_graph_budget(&g, true, 1_020),
            Err("max_frontier_rounds")
        );
        // ...mais un appel non-frontière (`light`) reste autorisé !
        assert!(check_graph_budget(&g, false, 1_020).is_ok());
        // Durée dépassée refuse tout.
        assert_eq!(
            check_graph_budget(&g, false, 1_600),
            Err("max_duration_secs")
        );
        // Quand l'étape 0 échoue sur budget_exhausted, B_light devient prête.
        fail_step_budget_exhausted(&mut g, 0, "max_frontier_rounds", 1_025);
        propagate_graph_state(&mut g, 1_025);
        assert_eq!(ready_waiting_steps(&g), vec!["B_light"]);

        // 3) Tableau noir structuré : seules les clés autorisées passent et sont injectées en pied.
        let output_text =
            "Travail fini.\n{\"blackboard\":{\"api_contract\":{\"v\":2},\"unauthorized\":true}}";
        let applied = apply_blackboard_updates(&mut g, 0, output_text, 1_030);
        assert_eq!(applied, 1);
        assert!(g.blackboard.contains_key("api_contract"));
        assert!(!g.blackboard.contains_key("unauthorized"));
        let (prompt_b, reads_count) =
            build_enriched_step_task(&g.steps[1], &g.steps, &g.blackboard);
        assert_eq!(reads_count, 1);
        assert!(prompt_b.starts_with("## Consigne de cette étape\nPlan B léger"));
        assert!(prompt_b.contains("## Tableau noir du graphe"));
        assert!(prompt_b.contains("`api_contract`"));
        assert!(!prompt_b.contains("Résultats des étapes préalables"));

        // Liste `blackboard_writes` vide sur B_light : aucune écriture acceptée.
        let denied =
            apply_blackboard_updates(&mut g, 1, "{\"blackboard\":{\"sneaky\":true}}", 1_035);
        assert_eq!(denied, 0);
        assert!(!g.blackboard.contains_key("sneaky"));

        // 4) Classification par jetons (évite le faux positif `mini` dans `gemini`).
        assert_eq!(
            super::native_delegation::classify_catalog_model_tier("gemini-2.5-pro"),
            GraphModelTier::Frontier
        );
        assert!(super::native_delegation::is_frontier_model_name(
            "gemini-2.5-pro"
        ));
        assert_eq!(
            super::native_delegation::classify_catalog_model_tier("gemini-2.5-flash"),
            GraphModelTier::Light
        );
        assert_eq!(
            super::native_delegation::classify_catalog_model_tier("gpt-5-mini"),
            GraphModelTier::Light
        );
        assert_eq!(
            super::native_delegation::classify_catalog_model_tier("claude-opus-4-6"),
            GraphModelTier::Frontier
        );
        assert_eq!(
            super::native_delegation::classify_catalog_model_tier("claude-sonnet-4-6"),
            GraphModelTier::Standard
        );
    }

    #[test]
    fn spec317_map_reduce_workers_chauds_et_best_of_n_escalade() {
        use crate::deterministic_gate::GateExecOutput;

        // 1) Validation : map + convergence mutuellement exclusifs.
        let mut both = sample_step("M", &[], "Traiter le fichier");
        both.map = Some(GraphMapSpec {
            items: vec!["a.rs".into(), "b.rs".into()],
            max_concurrency: 2,
            reuse_workers: true,
            fail_fast: false,
        });
        both.convergence = Some(GraphConvergenceLoop {
            verify: sample_auto("Vérifier"),
            max_iterations: 2,
            stop_on_stagnation: true,
            gate: None,
            escalation: None,
            different_provider: false,
            pre_verify: None,
        });
        let req_both = DelegateGraphRequest {
            request_id: "map-conv-conflict".into(),
            title: None,
            roadmap_ref: None,
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            on_complete_handoff: None,
            steps: vec![both],
            on_approve_land: None,
        };
        assert_eq!(
            validate_and_order_graph(&req_both).unwrap_err().0,
            "graph_invalid"
        );

        // 2) Validation : map.items borné (min 2, max 16) et max_concurrency (1..=4).
        let mut too_few = sample_step("M", &[], "Analyser");
        too_few.map = Some(GraphMapSpec {
            items: vec!["seul.rs".into()],
            max_concurrency: 2,
            reuse_workers: true,
            fail_fast: false,
        });
        assert_eq!(
            validate_and_order_graph(&DelegateGraphRequest {
                request_id: "map-min".into(),
                title: None,
                roadmap_ref: None,
                on_failure: GraphFailurePolicy::StopDependents,
                notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
                budget: None,
                on_complete_handoff: None,
                steps: vec![too_few],
                on_approve_land: None,
            })
            .unwrap_err()
            .0,
            "graph_invalid"
        );

        // 3) Validation Best-of-N : candidates=3 refusé sans gate, autorisé avec gate ; candidates=2 sans gate OK.
        let esc3 = GraphConvergenceEscalation {
            engine: None,
            model: None,
            effort: None,
            machine_id: None,
            extra_iterations: 1,
            on_stagnation: true,
            on_max_iterations: true,
            candidates: 3,
        };
        assert_eq!(
            validate_escalation_spec("S", 2, true, false, &esc3)
                .unwrap_err()
                .0,
            "graph_invalid"
        );
        assert!(validate_escalation_spec("S", 2, true, true, &esc3).is_ok());
        let mut esc2 = esc3.clone();
        esc2.candidates = 2;
        assert!(validate_escalation_spec("S", 2, true, false, &esc2).is_ok());

        // 4) Map-Reduce : préfixe stable en tête pour session neuve, delta court sur Continue,
        //    réutilisation des slots chauds, agrégation pour reduce, et fail_fast.
        let p_new = build_map_item_task("Consigne stable", "mod_a.rs", 0, 3, false);
        let p_new2 = build_map_item_task("Consigne stable", "mod_b.rs", 1, 3, false);
        let prefix_marker = "\n\n## Élément assigné";
        assert_eq!(
            p_new.split(prefix_marker).next().unwrap(),
            p_new2.split(prefix_marker).next().unwrap()
        );
        let p_cont = build_map_item_task("Consigne stable", "mod_c.rs", 2, 3, true);
        assert!(p_cont.starts_with("## Élément suivant du lot Map-Reduce (3/3)"));

        let map_spec = GraphMapSpec {
            items: vec!["a.rs".into(), "b.rs".into(), "c.rs".into()],
            max_concurrency: 2,
            reuse_workers: true,
            fail_fast: false,
        };
        let mut map_graph = NativeGraphRecord {
            graph_id: "g-map".into(),
            owner: "o".into(),
            owner_instance: "i".into(),
            request_id: "r-map".into(),
            title: None,
            roadmap_ref: None,
            bridget_build_id: "build317".into(),
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            budget_usage: NativeGraphBudgetUsage::default(),
            on_complete_handoff: None,
            handoff_receipt: None,
            on_approve_land: None,
            land_receipt: None,
            blackboard: BTreeMap::new(),
            state: "running".into(),
            topological_order: vec!["map_step".into(), "reduce_step".into()],
            steps: vec![
                NativeGraphStepRecord {
                    step_id: "map_step".into(),
                    depends_on: vec![],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: true,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    model_tier: Some(GraphModelTier::Light),
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: sample_auto("Auditer chaque module"),
                    convergence: None,
                    convergence_state: None,
                    map: Some(map_spec.clone()),
                    map_state: Some(init_map_state(&map_spec)),
                    state: "running".into(),
                    task_id: None,
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: Some(10),
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
                NativeGraphStepRecord {
                    step_id: "reduce_step".into(),
                    depends_on: vec!["map_step".into()],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: true,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: sample_auto("Synthétiser l'audit"),
                    convergence: None,
                    convergence_state: None,
                    map: None,
                    map_state: None,
                    state: "waiting_dependencies".into(),
                    task_id: None,
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: None,
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
            ],
            attested_permissions: None,
            parent_thread: None,
            communication_project: None,
            notice_sent: false,
            canonical: vec![1],
            created_at: 10,
            updated_at: 10,
        };
        // Simuler items 0 et 1 sur slots 0 et 1 -> item 0 termine et garde le worker chaud sur slot 0.
        {
            let ms = map_graph.steps[0].map_state.as_mut().unwrap();
            ms.worker_slots[0].busy = true;
            ms.worker_slots[0].task_id = Some("worker-0".into());
            ms.items[0].state = "running".into();
            ms.items[0].worker_slot = Some(0);
            ms.items[0].task_id = Some("worker-0".into());
            ms.worker_slots[1].busy = true;
            ms.worker_slots[1].task_id = Some("worker-1".into());
            ms.items[1].state = "running".into();
            ms.items[1].worker_slot = Some(1);
            ms.items[1].task_id = Some("worker-1".into());
        }
        apply_map_item_completed(&mut map_graph, 0, 0, Some("a.rs OK"), true, 20);
        {
            let ms = map_graph.steps[0].map_state.as_ref().unwrap();
            assert!(!ms.worker_slots[0].busy);
            assert_eq!(ms.worker_slots[0].task_id.as_deref(), Some("worker-0"));
            assert_eq!(ms.worker_slots[0].rounds_completed, 1);
            assert_eq!(map_graph.steps[0].state, "running");
        }
        // Item 2 réutilise slot 0 (`worker-0`), puis items 1 et 2 terminent -> map_step completed -> reduce_step prêt !
        {
            let ms = map_graph.steps[0].map_state.as_mut().unwrap();
            ms.worker_slots[0].busy = true;
            ms.items[2].state = "running".into();
            ms.items[2].worker_slot = Some(0);
            ms.items[2].task_id = Some("worker-0".into());
            ms.items[2].reused_worker = true;
            ms.reused_worker_hits += 1;
        }
        apply_map_item_completed(&mut map_graph, 0, 1, Some("b.rs OK"), true, 25);
        apply_map_item_completed(&mut map_graph, 0, 2, Some("c.rs OK"), true, 30);
        assert_eq!(map_graph.steps[0].state, "completed");
        assert_eq!(ready_waiting_steps(&map_graph), vec!["reduce_step"]);
        let (reduce_prompt, _) =
            build_enriched_step_task(&map_graph.steps[1], &map_graph.steps, &map_graph.blackboard);
        assert!(reduce_prompt.contains("[1/3] a.rs : completed | a.rs OK"));
        assert!(reduce_prompt.contains("[3/3] c.rs : completed | c.rs OK"));

        // 5) Map fail_fast saute les items encore pending dès le premier échec.
        let mut ff_graph = map_graph.clone();
        ff_graph.steps[0].state = "running".into();
        let mut ff_spec = map_spec;
        ff_spec.fail_fast = true;
        ff_graph.steps[0].map_state = Some(init_map_state(&ff_spec));
        ff_graph.steps[0].map_state.as_mut().unwrap().items[0].state = "running".into();
        apply_map_item_failed(&mut ff_graph, 0, 0, false, Some("boom".into()), 40);
        let ff_ms = ff_graph.steps[0].map_state.as_ref().unwrap();
        assert_eq!(ff_ms.items[0].state, "failed");
        assert_eq!(ff_ms.items[1].state, "skipped");
        assert_eq!(ff_ms.items[2].state, "skipped");
        assert_eq!(ff_graph.steps[0].state, "failed");
        assert_eq!(
            ff_graph.steps[0].error.as_deref(),
            Some("map_items_failed:1/3 (skipped=2)")
        );

        let mut partial = map_graph.clone();
        let step = &mut partial.steps[0];
        let item = &mut step.map_state.as_mut().unwrap().items[2];
        item.state = "cancelled".into();
        item.result_excerpt = None;
        assert!(finalize_map_step_if_done(step, 45));
        let expected = "map_items_failed:0/3 (cancelled=1)";
        assert_eq!(step.error.as_deref(), Some(expected));
        assert_eq!(step.state, "failed");
        // La lecture d’un reçu ancien présente le même bilan sans le modifier.
        step.error = Some("map_items_failed:0/3".into());
        assert_eq!(graph_view(&partial)["steps"][0]["error"], expected);
        assert!(format_graph_summary_message(&partial).contains(expected));
        assert_eq!(
            partial.steps[0].error.as_deref(),
            Some("map_items_failed:0/3")
        );

        // 5b) Validation P1-1 : workspace='shared' interdit pour Map max_concurrency>1 en écriture
        //     et pour Best-of-N candidates>1 hors discovery ; troncature P2-1 garde la ligne item intacte.
        let mut shared_map = sample_step("M_shared", &[], "Modifier");
        shared_map.delegation.workspace = Some(WorkspaceRequest::Shared {});
        shared_map.map = Some(GraphMapSpec {
            items: vec!["a.rs".into(), "b.rs".into()],
            max_concurrency: 2,
            reuse_workers: true,
            fail_fast: false,
        });
        assert_eq!(
            validate_and_order_graph(&DelegateGraphRequest {
                request_id: "map-shared-bad".into(),
                title: None,
                roadmap_ref: None,
                on_failure: GraphFailurePolicy::StopDependents,
                notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
                budget: None,
                on_complete_handoff: None,
                steps: vec![shared_map],
                on_approve_land: None,
            })
            .unwrap_err()
            .0,
            "graph_invalid"
        );
        let huge_base = "é".repeat(40_000);
        let clipped_prompt = build_map_item_task(&huge_base, "cible_critique.rs", 0, 2, false);
        assert!(clipped_prompt.len() <= MAX_TASK_BYTES);
        assert!(clipped_prompt.contains("cible_critique.rs"));

        // 6) Escalade Best-of-N (3 candidats + porte déterministe) :
        //    candidat 0 rejeté par la porte (0 appel vérificateur), candidat 1 approuvé ->
        //    gagne immédiatement et annule candidat 2 encore actif !
        let mut bn_step = NativeGraphStepRecord {
            step_id: "hard_fix".into(),
            depends_on: vec![],
            base_from_step: None,
            origin_base_commit: None,
            pass_dependency_results: true,
            when: GraphStepCondition::AllSucceeded,
            when_outcomes: Vec::new(),
            model_tier: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            blackboard_reads: Vec::new(),
            blackboard_writes: Vec::new(),
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            metrics_recorded: false,
            delegation: sample_auto("Corriger le bug complexe"),
            convergence: Some(GraphConvergenceLoop {
                verify: sample_auto("Vérifier la correction"),
                max_iterations: 2,
                stop_on_stagnation: true,
                gate: Some(GraphDeterministicGate {
                    argv: vec!["cargo".into(), "test".into()],
                    timeout_secs: 60,
                }),
                escalation: Some(esc3),
                different_provider: true,
                pre_verify: None,
            }),
            convergence_state: Some(NativeGraphConvergenceState {
                current_iteration: 2,
                max_iterations: 2,
                total_max_iterations: 2,
                stop_on_stagnation: true,
                phase: "verifying".into(),
                escalation_tier: 0,
                tier_escalated: false,
                escalated_from_reason: None,
                producer_task_id: Some("prod-t0".into()),
                prior_producer_task_ids: Vec::new(),
                producer_expected_round: 2,
                verifier_task_id: Some("ver-t0".into()),
                last_producer_commit: Some("a".repeat(40)),
                last_blocking_fingerprint: None,
                seen_commits: vec!["a".repeat(40)],
                seen_blocking_fingerprints: Vec::new(),
                gate_runs: 0,
                gate_failures: 0,
                gate_saved_verifier_calls: 0,
                stagnation_saved_iterations: 0,
                metrics_recorded: false,
                outcome: None,
                iterations: vec![mk_test_iter(
                    2,
                    0,
                    "prod-t0",
                    2,
                    Some("a".repeat(40)),
                    Some("ver-t0"),
                )],
                escalation_candidates: Vec::new(),
                winning_candidate_id: None,
                candidates_cancelled: 0,
                verifier_start_retries: 0,
                verifier_capacity_waits: 0,
                verifier_retry_after: None,
                verifier_exhausted_families: Vec::new(),
                gate_transient_retries: 0,
                gate_retry_after: None,
                pre_verify_completed_iteration: 0,
                pre_verify_active: false,
            }),
            map: None,
            map_state: None,
            state: "running".into(),
            task_id: Some("ver-t0".into()),
            error: None,
            error_detail: None,
            result_excerpt: None,
            factual_summary: None,
            started_at: Some(10),
            finished_at: None,
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
        };
        // Plafond atteint au palier 0 -> déclenche escalade Best-of-N (3 candidats).
        apply_verifier_verdict(
            &mut bn_step,
            parse_convergence_verdict(
                "{\"verdict\":\"revise\",\"reason\":\"cas limite manquant\",\"blocking_points\":[\"edge\"]}",
            ),
            50,
        );
        let cs = bn_step.convergence_state.as_mut().unwrap();
        assert_eq!(cs.phase, "escalating_candidates");
        assert!(cs.tier_escalated);
        assert_eq!(cs.escalation_candidates.len(), 3);
        // Simuler les 3 producteurs lancés.
        cs.escalation_candidates[0].phase = "producing".into();
        cs.escalation_candidates[0].producer_task_id = Some("cand-0-prod".into());
        cs.escalation_candidates[1].phase = "producing".into();
        cs.escalation_candidates[1].producer_task_id = Some("cand-1-prod".into());
        cs.escalation_candidates[2].phase = "producing".into();
        cs.escalation_candidates[2].producer_task_id = Some("cand-2-prod".into());

        // Candidat 0 termine mais échoue à la porte déterministe -> rejeté sans vérificateur.
        apply_escalation_candidate_producer_result(
            &mut bn_step,
            0,
            Some("1".repeat(40)),
            Some("essai 0".into()),
            json!({"commit": "1".repeat(40)}),
            60,
        );
        assert_eq!(
            bn_step
                .convergence_state
                .as_ref()
                .unwrap()
                .escalation_candidates[0]
                .phase,
            "pending_gate"
        );
        apply_escalation_candidate_gate(
            &mut bn_step,
            0,
            GateExecOutput {
                passed: false,
                exit_code: Some(1),
                timed_out: false,
                duration_ms: 100,
                output_excerpt: "test failed".into(),
                unavailable_reason: None,
            },
            61,
        );
        assert_eq!(
            bn_step
                .convergence_state
                .as_ref()
                .unwrap()
                .escalation_candidates[0]
                .phase,
            "rejected"
        );
        assert_eq!(
            bn_step
                .convergence_state
                .as_ref()
                .unwrap()
                .gate_saved_verifier_calls,
            1
        );

        // Candidat 1 passe la porte et reçoit `approve` -> gagne immédiatement et annule candidat 2 !
        apply_escalation_candidate_producer_result(
            &mut bn_step,
            1,
            Some("2".repeat(40)),
            Some("correctif propre".into()),
            json!({"commit": "2".repeat(40)}),
            65,
        );
        apply_escalation_candidate_gate(
            &mut bn_step,
            1,
            GateExecOutput {
                passed: true,
                exit_code: Some(0),
                timed_out: false,
                duration_ms: 120,
                output_excerpt: "ok".into(),
                unavailable_reason: None,
            },
            66,
        );
        assert_eq!(
            bn_step
                .convergence_state
                .as_ref()
                .unwrap()
                .escalation_candidates[1]
                .phase,
            "pending_verify"
        );
        bn_step
            .convergence_state
            .as_mut()
            .unwrap()
            .escalation_candidates[1]
            .phase = "verifying".into();
        bn_step
            .convergence_state
            .as_mut()
            .unwrap()
            .escalation_candidates[1]
            .verifier_task_id = Some("cand-1-ver".into());
        let to_cancel = apply_escalation_candidate_verdict(
            &mut bn_step,
            1,
            ParsedVerdict::Approve {
                reason: "fix complet".into(),
            },
            70,
        );
        assert_eq!(to_cancel, vec!["cand-2-prod".to_string()]);
        assert_eq!(bn_step.state, "completed");
        assert_eq!(bn_step.task_id.as_deref(), Some("cand-1-prod"));
        let cs_done = bn_step.convergence_state.as_ref().unwrap();
        assert_eq!(cs_done.outcome.as_deref(), Some("approved"));
        assert_eq!(cs_done.winning_candidate_id, Some(1));
        assert_eq!(cs_done.candidates_cancelled, 1);
        assert_eq!(cs_done.escalation_candidates[2].phase, "cancelled");
    }

    #[test]
    fn spec319_activity_list_detail_cancel_and_agent_refusal() {
        let (mut st, _config) =
            super::super::presence_tests::state_with_registered_agent("spec319-activity");
        let agent = st.presences["instance-1"].name.clone();

        // Connexion humaine locale autorisée (ControlStateV1 + issuer_scope bridget-control-cli).
        st.connection_roles
            .insert("human-cli".into(), ConnectionRole::Client);
        st.client_negotiations.insert(
            "human-cli".into(),
            super::super::NegotiatedClient {
                version: CLIENT_CONTRACT_VERSION,
                issuer_scope: crate::communication::issuer_scope("bridget-control-cli"),
                capabilities: vec![ClientCapability::ControlStateV1],
            },
        );
        // Connexion d'agent enregistrée (doit être refusée sur ActivityList / Detail / Cancel).
        st.connection_roles
            .insert("agent-conn".into(), ConnectionRole::Client);
        st.conn_names.insert("agent-conn".into(), agent.clone());
        st.client_negotiations.insert(
            "agent-conn".into(),
            super::super::NegotiatedClient {
                version: CLIENT_CONTRACT_VERSION,
                issuer_scope: crate::communication::issuer_scope("bridget-control-cli"),
                capabilities: vec![ClientCapability::ControlStateV1],
            },
        );

        // Construire 1 graphe actif (convergence + Plan B écarté) et 1 graphe terminé + 2 tâches
        // (1 liée au graphe, 1 unitaire).
        let now = 1_795_872_000i64;
        let graph_active = NativeGraphRecord {
            graph_id: "g-act-1".into(),
            owner: agent.clone(),
            owner_instance: "instance-1".into(),
            request_id: "req-g1".into(),
            title: Some("Graphe actif <script>x</script>".into()),
            roadmap_ref: None,
            bridget_build_id: "build-test".into(),
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: Some(bridget_transport::protocol::GraphBudget {
                max_total_rounds: Some(8),
                max_frontier_rounds: Some(2),
                max_duration_secs: None,
            }),
            budget_usage: NativeGraphBudgetUsage {
                total_rounds_used: 2,
                frontier_rounds_used: 0,
                exhausted_reason: None,
            },
            on_complete_handoff: None,
            handoff_receipt: None,
            on_approve_land: None,
            land_receipt: None,
            blackboard: std::collections::BTreeMap::from([(
                "plan_verdict".into(),
                NativeGraphBlackboardEntry {
                    value: json!("ok"),
                    updated_by_step: "dev".into(),
                    updated_at: now + 15,
                },
            )]),
            state: "running".into(),
            topological_order: vec!["dev".into(), "plan_b".into()],
            steps: vec![
                NativeGraphStepRecord {
                    step_id: "dev".into(),
                    depends_on: vec![],
                    base_from_step: None,
                    origin_base_commit: None,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: vec![],
                    pass_dependency_results: true,
                    model_tier: Some(bridget_transport::protocol::GraphModelTier::Standard),
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: vec![],
                    blackboard_writes: vec!["plan_verdict".into()],
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 1,
                    metrics_recorded: false,
                    delegation: sample_auto("Implémenter la feature"),
                    convergence: Some(GraphConvergenceLoop {
                        verify: sample_auto("Vérifier"),
                        gate: None,
                        escalation: None,
                        max_iterations: 3,
                        stop_on_stagnation: true,
                        different_provider: true,
                        pre_verify: None,
                    }),
                    convergence_state: Some(NativeGraphConvergenceState {
                        current_iteration: 2,
                        max_iterations: 3,
                        total_max_iterations: 3,
                        stop_on_stagnation: true,
                        phase: "verifying".into(),
                        escalation_tier: 0,
                        tier_escalated: false,
                        escalated_from_reason: None,
                        producer_task_id: None,
                        prior_producer_task_ids: vec![],
                        producer_expected_round: 1,
                        verifier_task_id: None,
                        last_producer_commit: None,
                        last_blocking_fingerprint: None,
                        seen_commits: vec![],
                        seen_blocking_fingerprints: vec![],
                        gate_runs: 1,
                        gate_failures: 0,
                        gate_saved_verifier_calls: 0,
                        stagnation_saved_iterations: 0,
                        metrics_recorded: false,
                        outcome: None,
                        iterations: vec![NativeGraphConvergenceIteration {
                            iteration: 1,
                            tier: 0,
                            producer_task_id: None,
                            producer_round: 1,
                            producer_commit: None,
                            producer_engine: Some("codex".into()),
                            producer_model: Some("gpt-5".into()),
                            gate_passed: Some(true),
                            gate_exit_code: Some(0),
                            gate_timed_out: false,
                            gate_duration_ms: Some(120),
                            gate_output_excerpt: Some("ok".into()),
                            verifier_task_id: None,
                            verifier_engine: Some("claude".into()),
                            verifier_model: Some("claude-sonnet".into()),
                            verifier_orthogonal: Some(true),
                            verdict: Some("revise".into()),
                            reason: Some("ajouter un test".into()),
                            blocking_points: vec!["test manquant".into()],
                            blocking_fingerprint: None,
                            started_at: Some(now + 2),
                            finished_at: Some(now + 10),
                        }],
                        escalation_candidates: vec![],
                        winning_candidate_id: None,
                        candidates_cancelled: 0,
                        verifier_start_retries: 0,
                        verifier_capacity_waits: 0,
                        verifier_retry_after: None,
                        verifier_exhausted_families: Vec::new(),
                        gate_transient_retries: 0,
                        gate_retry_after: None,
                        pre_verify_completed_iteration: 0,
                        pre_verify_active: false,
                    }),
                    map: None,
                    map_state: None,
                    state: "running".into(),
                    task_id: Some("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".into()),
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: Some(now + 1),
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
                NativeGraphStepRecord {
                    step_id: "plan_b".into(),
                    depends_on: vec!["dev".into()],
                    base_from_step: None,
                    origin_base_commit: None,
                    when: GraphStepCondition::AnyFailed,
                    when_outcomes: vec![],
                    pass_dependency_results: true,
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: vec![],
                    blackboard_writes: vec![],
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: sample_auto("Plan B"),
                    convergence: None,
                    convergence_state: None,
                    map: None,
                    map_state: None,
                    state: "waiting_dependencies".into(),
                    task_id: None,
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: None,
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
            ],
            attested_permissions: None,
            parent_thread: None,
            communication_project: None,
            notice_sent: false,
            canonical: vec![1],
            created_at: now,
            updated_at: now + 15,
        };
        let mut graph_done = graph_active.clone();
        graph_done.graph_id = "g-done-1".into();
        graph_done.request_id = "req-g2".into();
        graph_done.state = "completed".into();
        graph_done.steps[0].state = "completed".into();
        graph_done.steps[0].finished_at = Some(now + 20);
        graph_done.steps[1].state = "skipped_condition_not_met".into();
        graph_done.steps[1].finished_at = Some(now + 20);

        let wm0 = st.delegation_store.activity_watermark();
        st.delegation_store.save_graph(&graph_active).unwrap();
        let wm1 = st.delegation_store.activity_watermark();
        assert!(
            wm1.1 > wm0.1,
            "watermark generation doit croître même dans la même seconde"
        );
        st.delegation_store.save_graph(&graph_done).unwrap();

        // Insérer 1 tâche unitaire et 1 sous-tâche liée au graphe.
        let mut task_standalone = crate::delegation::lineage_test_task(
            "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            &agent,
            "instance-1",
            "instance-1",
            "child-standalone",
            Some("child-inst-1"),
            "working",
            now + 5,
        );
        task_standalone.updated_at = now + 5;
        st.delegation_store
            .insert(&task_standalone, "req-standalone", b"c1")
            .unwrap();

        let mut task_sub = crate::delegation::lineage_test_task(
            "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            &agent,
            "instance-1",
            "instance-1",
            "child-sub",
            Some("child-inst-2"),
            "working",
            now + 1,
        );
        task_sub.updated_at = now + 1;
        st.delegation_store
            .insert(&task_sub, "req-sub", b"c2")
            .unwrap();
        st.delegation_store
            .bind_graph_step_task(&task_sub.task_id, "g-act-1", "dev", true)
            .unwrap();

        let shared = Arc::new(Mutex::new(st));

        // 1) Refus agent enregistré sur les 3 endpoints
        for res in [
            handle_activity_list(
                "agent-conn",
                None,
                None,
                None,
                None,
                None,
                false,
                None,
                false,
                &shared,
            ),
            handle_activity_detail("agent-conn", "graph", "g-act-1", &shared),
            handle_activity_graph_cancel("agent-conn", "g-act-1", &shared),
        ] {
            assert_eq!(res["status"], "refused");
            assert_eq!(res["code"], "human_principal_required");
        }

        // 2) Watermark O(1) humain
        let wm = handle_activity_list(
            "human-cli",
            None,
            None,
            None,
            None,
            None,
            false,
            None,
            true,
            &shared,
        );
        assert_eq!(wm["status"], "ok");
        assert_eq!(wm["watermark"]["active_graphs"], 1);
        assert_eq!(wm["watermark"]["active_tasks"], 1);

        // 3) Liste unifiée : la sous-tâche `aaaa...` NE doit PAS apparaître comme tâche unitaire !
        let list = handle_activity_list(
            "human-cli",
            None,
            None,
            None,
            None,
            None,
            false,
            Some(10),
            false,
            &shared,
        );
        assert_eq!(list["status"], "ok");
        let items = list["items"].as_array().unwrap();
        assert_eq!(
            items.len(),
            3,
            "2 graphes + 1 tâche unitaire (sous-tâche exclue)"
        );
        assert!(
            !items
                .iter()
                .any(|it| it["id"] == "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        );
        // Actifs en tête
        assert_eq!(items[0]["is_active"], true);
        assert_eq!(items[1]["is_active"], true);
        assert_eq!(items[2]["is_active"], false);

        // Filtre `kind=graph` + `state=completed` appliqué AVANT `limit=1`
        let filtered = handle_activity_list(
            "human-cli",
            Some("completed"),
            Some("graph"),
            None,
            None,
            None,
            false,
            Some(1),
            false,
            &shared,
        );
        let f_items = filtered["items"].as_array().unwrap();
        assert_eq!(f_items.len(), 1);
        assert_eq!(f_items[0]["id"], "g-done-1");

        // Recherche par mots-clés (titre/étape/ID) + multi_only + nom de projet `.git`
        let searched = handle_activity_list(
            "human-cli",
            None,
            None,
            None,
            None,
            Some("g-done-1 plan_b"),
            true,
            Some(10),
            false,
            &shared,
        );
        assert_eq!(searched["items"].as_array().unwrap().len(), 1);
        assert_eq!(searched["items"][0]["id"], "g-done-1");
        assert_eq!(
            short_project_name("/Volumes/8TB2/opus2D/.git").as_deref(),
            Some("opus2D")
        );

        // 4) Détail graphe : timeline reconstituée déterministe + finished_at dérivé + exit_conditions
        let det_g = handle_activity_detail("human-cli", "graph", "g-done-1", &shared);
        assert_eq!(det_g["status"], "ok");
        assert_eq!(det_g["graph"]["timeline_reconstructed"], true);
        assert_eq!(det_g["graph"]["finished_at"], now + 20);
        let tl = det_g["graph"]["timeline"].as_array().unwrap();
        assert!(tl.len() >= 5);
        assert_eq!(tl[0]["kind"], "graph_created");
        assert_eq!(tl.last().unwrap()["kind"], "graph_finished");
        assert_eq!(
            det_g["graph"]["steps"][0]["exit_conditions"]["convergence"]["max_iterations"],
            3
        );

        // 5) Détail tâche liée -> expose `graph_link`
        let det_sub = handle_activity_detail(
            "human-cli",
            "task",
            "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            &shared,
        );
        assert_eq!(det_sub["status"], "ok");
        assert_eq!(det_sub["task"]["graph_link"]["graph_id"], "g-act-1");

        // 6) Annulation graphe terminal refusée (`graph_not_active`)
        let cancel_done = handle_activity_graph_cancel("human-cli", "g-done-1", &shared);
        assert_eq!(cancel_done["status"], "refused");
        assert_eq!(cancel_done["code"], "graph_not_active");

        // 7) Annulation graphe actif réussit et passe les étapes en `cancelled`
        let cancel_ok = handle_activity_graph_cancel("human-cli", "g-act-1", &shared);
        assert_eq!(cancel_ok["status"], "ok");
        assert_eq!(cancel_ok["state"], "cancelled");
        assert!(cancel_ok["cancelled_tasks"].is_u64());
    }

    #[test]
    fn convergence_remote_producer_commit_source_commit_view_and_guards() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-conv-remote-commit-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store = DelegationStore::open(&dir.join("bridget.db")).unwrap();

        let sha_origin = "5bcdeb22cc196f0cef0f078653505b32c18fbf6f";
        let sha_prod = "004d2485b408bcc650f6706530b4c01b230d62c0";
        let sha_prod2 = "1111111111111111111111111111111111111111";

        let mut producer = crate::delegation::lineage_test_task(
            "aad84539-856f-4ed7-99a8-f17bdd2adca7",
            "multiverse",
            "inst-1",
            "inst-1",
            "child-prod",
            Some("child-inst-1"),
            "result_available",
            100,
        );
        producer.remote_placement = Some(bridget_transport::protocol::RemotePlacement {
            machine_id: "cartae".into(),
            worker_id: "worker-cartae".into(),
            provisioning_revision: 1,
            project_id: "auto-54c0347616de987c5493e28c7690a30a".into(),
            mapping_revision: 1,
            origin_host: "monordinateur".into(),
            origin_cwd: "/Users/moi/Nextcloud/10.Scripts/73.parix".into(),
            source_root_identity: "/home/moi/.local/share/bridget-projects/auto-54c0/mirror.git"
                .into(),
            relative_cwd: ".".into(),
            execution_cwd:
                "/home/moi/.local/share/bridget-projects/auto-54c0/repository/.worktrees/aad84539"
                    .into(),
            base_commit: Some(sha_origin.into()),
            definition_digest: "def".into(),
            permission_digest: "perm".into(),
        });
        producer.workspace = Some(crate::delegation::WorkspaceRecord {
            strategy: crate::delegation::WorkspaceStrategy::Worktree,
            commit_view: None,
            state: crate::delegation::WorkspaceState::Kept,
            toplevel: "/home/moi/.local/share/bridget-projects/auto-54c0/repository".into(),
            path:
                "/home/moi/.local/share/bridget-projects/auto-54c0/repository/.worktrees/aad84539"
                    .into(),
            branch: "bridget/aad84539".into(),
            base_commit: sha_origin.into(),
            head_commit: Some(sha_prod.into()),
            branch_commit: Some(sha_prod.into()),
            head_on_branch: Some(true),
            commit_count: Some(1),
            commits: vec![],
            truncated: false,
            dirty: Some(false),
        });
        store.insert(&producer, "req-prod", b"c1").unwrap();

        let mut step_initial = sample_auto("impl");
        step_initial.cwd = "/Users/moi/Nextcloud/10.Scripts/73.parix".into();
        step_initial.expected_base_commit = Some(sha_origin.into());
        step_initial.workspace = Some(WorkspaceRequest::Worktree {
            base_ref: Some(sha_origin.into()),
            branch: None,
        });

        // 1) Vérificateur sur la même machine (`cartae`) avec `commit_view` -> preuve interne résolue
        let mut verify_same = sample_auto("verify");
        verify_same.cwd = step_initial.cwd.clone();
        verify_same.machine_id = Some("cartae".into());
        verify_same.workspace = Some(WorkspaceRequest::CommitView {});
        apply_commit_to_delegation(&mut verify_same, Some(sha_prod));
        let src = resolve_graph_producer_commit_source(
            &store,
            "multiverse",
            &step_initial,
            Some(&producer.task_id),
            Some(sha_prod),
            &mut verify_same,
        )
        .expect("preuve producteur distante attendue sur cartae");
        assert_eq!(src.machine_id, "cartae");
        assert_eq!(src.project_id, "auto-54c0347616de987c5493e28c7690a30a");
        assert_eq!(src.origin_base_commit.as_deref(), Some(sha_origin));
        assert_eq!(src.produced_commit, sha_prod);

        // La validation côté hôte parent vérifie le commit d'origine (`sha_origin`),
        // tandis que la requête vers le worker conserve `sha_prod`.
        let val_source =
            super::native_delegation::routing_source_base_for_validation(&verify_same, Some(&src))
                .unwrap();
        assert_eq!(val_source.expected_base_commit.as_deref(), Some(sha_origin));
        assert_eq!(verify_same.expected_base_commit.as_deref(), Some(sha_prod));

        // La préparation de projet saute uniquement le worker producteur déjà mappé.
        assert!(
            super::native_delegation::skip_project_preparation_for_producer(
                &verify_same,
                "cartae",
                Some("auto-54c0347616de987c5493e28c7690a30a"),
                Some(&src),
            )
        );
        assert!(
            !super::native_delegation::skip_project_preparation_for_producer(
                &verify_same,
                "ksstore",
                Some("auto-54c0347616de987c5493e28c7690a30a"),
                Some(&src),
            )
        );

        // 2) Vérificateur sans `machine_id` -> auto-épinglé sur `cartae`
        let mut verify_auto = sample_auto("verify");
        verify_auto.cwd = step_initial.cwd.clone();
        verify_auto.machine_id = None;
        verify_auto.workspace = Some(WorkspaceRequest::CommitView {});
        apply_commit_to_delegation(&mut verify_auto, Some(sha_prod));
        let src_auto = resolve_graph_producer_commit_source(
            &store,
            "multiverse",
            &step_initial,
            Some(&producer.task_id),
            Some(sha_prod),
            &mut verify_auto,
        );
        assert!(src_auto.is_some());
        assert_eq!(verify_auto.machine_id.as_deref(), Some("cartae"));

        // 3) Vérificateur avec `machine_id` explicite différent (`ksstore`) -> contrainte respectée, pas de contournement
        let mut verify_other = sample_auto("verify");
        verify_other.cwd = step_initial.cwd.clone();
        verify_other.machine_id = Some("ksstore".into());
        verify_other.workspace = Some(WorkspaceRequest::CommitView {});
        apply_commit_to_delegation(&mut verify_other, Some(sha_prod));
        assert!(
            resolve_graph_producer_commit_source(
                &store,
                "multiverse",
                &step_initial,
                Some(&producer.task_id),
                Some(sha_prod),
                &mut verify_other,
            )
            .is_none()
        );
        assert_eq!(verify_other.machine_id.as_deref(), Some("ksstore"));

        // 4) Gardes de sécurité : autre propriétaire ou commit non attesté par la tâche -> refusé (`None`)
        assert!(
            resolve_graph_producer_commit_source(
                &store,
                "autre-agent",
                &step_initial,
                Some(&producer.task_id),
                Some(sha_prod),
                &mut verify_same,
            )
            .is_none()
        );
        assert!(
            resolve_graph_producer_commit_source(
                &store,
                "multiverse",
                &step_initial,
                Some(&producer.task_id),
                Some(sha_prod2),
                &mut verify_same,
            )
            .is_none()
        );

        // 5) Escalade / worktree dérivé d'un commit distant -> `base_ref` substitué pour l'hôte parent uniquement
        let mut esc_prod = sample_auto("esc");
        esc_prod.cwd = step_initial.cwd.clone();
        esc_prod.machine_id = Some("cartae".into());
        esc_prod.workspace = Some(WorkspaceRequest::Worktree {
            base_ref: Some(sha_prod.into()),
            branch: None,
        });
        esc_prod.expected_base_commit = Some(sha_prod.into());
        let val_wt =
            super::native_delegation::routing_source_base_for_validation(&esc_prod, Some(&src))
                .unwrap();
        assert_eq!(val_wt.expected_base_commit.as_deref(), Some(sha_origin));
        assert_eq!(
            val_wt.workspace,
            Some(WorkspaceRequest::Worktree {
                base_ref: Some(sha_origin.into()),
                branch: None,
            })
        );

        // 6) Escalade palier 1 (`produce-new` / Best-of-N) : `cs.producer_task_id` a été vidé
        // et la tâche productrice archivée dans `cs.prior_producer_task_ids` ; la source distante
        // doit être retrouvée, épingler `cartae` et substituer `origin_base_commit` à la validation.
        let cs_escalated = NativeGraphConvergenceState {
            current_iteration: 4,
            max_iterations: 4,
            total_max_iterations: 4,
            stop_on_stagnation: true,
            phase: "pending_produce".into(),
            escalation_tier: 1,
            tier_escalated: true,
            escalated_from_reason: Some("max_iterations_reached".into()),
            producer_task_id: None,
            prior_producer_task_ids: vec![producer.task_id.clone()],
            producer_expected_round: 3,
            verifier_task_id: None,
            last_producer_commit: Some(sha_prod.into()),
            last_blocking_fingerprint: None,
            seen_commits: vec![sha_prod.into()],
            seen_blocking_fingerprints: Vec::new(),
            gate_runs: 3,
            gate_failures: 3,
            gate_saved_verifier_calls: 3,
            stagnation_saved_iterations: 0,
            metrics_recorded: false,
            outcome: None,
            iterations: Vec::new(),
            escalation_candidates: Vec::new(),
            winning_candidate_id: None,
            candidates_cancelled: 0,
            verifier_retry_after: None,
            verifier_start_retries: 0,
            verifier_capacity_waits: 0,
            verifier_exhausted_families: Vec::new(),
            gate_retry_after: None,
            pre_verify_completed_iteration: 0,
            pre_verify_active: false,
            gate_transient_retries: 0,
        };
        let mut esc_auto = sample_auto("esc-t1");
        esc_auto.cwd = step_initial.cwd.clone();
        esc_auto.machine_id = None;
        esc_auto.workspace = Some(WorkspaceRequest::Worktree {
            base_ref: Some(sha_prod.into()),
            branch: None,
        });
        apply_commit_to_delegation(&mut esc_auto, cs_escalated.last_producer_commit.as_deref());
        let src_esc = resolve_convergence_producer_commit_source(
            &store,
            "multiverse",
            &step_initial,
            Some(sha_origin),
            &cs_escalated,
            None,
            &mut esc_auto,
        )
        .expect("source distante retrouvée via prior_producer_task_ids");
        assert_eq!(esc_auto.machine_id.as_deref(), Some("cartae"));
        assert_eq!(src_esc.machine_id, "cartae");
        assert_eq!(src_esc.origin_base_commit.as_deref(), Some(sha_origin));
        assert_eq!(src_esc.produced_commit, sha_prod);
        let val_esc =
            super::native_delegation::routing_source_base_for_validation(&esc_auto, Some(&src_esc))
                .unwrap();
        assert_eq!(val_esc.expected_base_commit.as_deref(), Some(sha_origin));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec381_static_prevalidation_dirty_gate_and_fallback_guards() {
        let valid_sha = "5bcdeb22cc196f0cef0f078653505b32c18fbf6f";
        let mk_req = |rid: &str, step| DelegateGraphRequest {
            request_id: rid.into(),
            title: None,
            roadmap_ref: None,
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            on_complete_handoff: None,
            steps: vec![step],
            on_approve_land: None,
        };

        // 1) Pré-validation statique à t=0 : agent_type interdit dans un graphe
        let mut s_agent = sample_step("s1", &[], "impl");
        s_agent.delegation.agent_type = Some("codex".into());
        let err = validate_and_order_graph(&mk_req("req-381-agent", s_agent)).unwrap_err();
        assert_eq!(err.0, "graph_invalid");
        assert!(err.1.contains("agent_type"));

        // 2) Pré-validation statique : cwd relatif ou avec `..` refusé à t=0
        let mut s_cwd = sample_step("s1", &[], "impl");
        s_cwd.delegation.cwd = "relative/path".into();
        assert_eq!(
            validate_and_order_graph(&mk_req("req-381-cwd", s_cwd))
                .unwrap_err()
                .0,
            "graph_invalid"
        );

        // 3) Pré-validation statique : Worktree sans expected_base_commit sur step.delegation refusé
        let mut s_wt = sample_step("s1", &[], "impl");
        s_wt.delegation.workspace = Some(WorkspaceRequest::Worktree {
            base_ref: Some(valid_sha.into()),
            branch: None,
        });
        s_wt.delegation.expected_base_commit = None;
        let err_wt = validate_and_order_graph(&mk_req("req-381-wt", s_wt)).unwrap_err();
        assert_eq!(err_wt.0, "graph_invalid");
        assert!(err_wt.1.contains("expected_base_commit"));

        // 4) Pré-validation statique : CommitView hors posture discovery refusé ;
        //    CommitView en posture discovery SANS expected_base_commit sur convergence.verify ACCEPTÉ
        let mut s_bad_ver = sample_step("s1", &[], "impl");
        s_bad_ver.delegation.expected_base_commit = Some(valid_sha.into());
        s_bad_ver.delegation.workspace = Some(WorkspaceRequest::Worktree {
            base_ref: Some(valid_sha.into()),
            branch: None,
        });
        let mut ver_bad = sample_auto("verify");
        ver_bad.posture = Some(SpawnPosture::Development);
        ver_bad.workspace = Some(WorkspaceRequest::CommitView {});
        s_bad_ver.convergence = Some(GraphConvergenceLoop {
            verify: ver_bad,
            max_iterations: 2,
            different_provider: true,
            stop_on_stagnation: true,
            gate: None,
            escalation: None,
            pre_verify: None,
        });
        assert_eq!(
            validate_and_order_graph(&mk_req("req-381-ver-bad", s_bad_ver))
                .unwrap_err()
                .0,
            "graph_invalid"
        );

        let mut s_ok_ver = sample_step("s1", &[], "impl");
        s_ok_ver.delegation.expected_base_commit = Some(valid_sha.into());
        s_ok_ver.delegation.workspace = Some(WorkspaceRequest::Worktree {
            base_ref: Some(valid_sha.into()),
            branch: None,
        });
        let mut ver_ok = sample_auto("verify");
        ver_ok.posture = Some(SpawnPosture::Discovery);
        ver_ok.workspace = Some(WorkspaceRequest::CommitView {});
        ver_ok.expected_base_commit = None;
        s_ok_ver.convergence = Some(GraphConvergenceLoop {
            verify: ver_ok,
            max_iterations: 2,
            different_provider: true,
            stop_on_stagnation: true,
            gate: None,
            escalation: None,
            pre_verify: None,
        });
        assert!(validate_and_order_graph(&mk_req("req-381-ver-ok", s_ok_ver)).is_ok());

        // 5) Porte déterministe : gate_worktree_dirty déclenche une révision producteur bornée,
        //    puis stagne proprement si répété ; une vraie indisponibilité reste fail-closed.
        let mut step = NativeGraphStepRecord {
            step_id: "s1".into(),
            depends_on: vec![],
            base_from_step: None,
            origin_base_commit: None,
            pass_dependency_results: true,
            when: GraphStepCondition::AllSucceeded,
            when_outcomes: vec![],
            model_tier: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            blackboard_reads: vec![],
            blackboard_writes: vec![],
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            metrics_recorded: false,
            delegation: sample_auto("impl"),
            convergence: Some(GraphConvergenceLoop {
                verify: sample_auto("verify"),
                max_iterations: 3,
                different_provider: true,
                stop_on_stagnation: true,
                gate: Some(bridget_transport::protocol::GraphDeterministicGate {
                    argv: vec!["true".into()],
                    timeout_secs: 60,
                }),
                escalation: None,
                pre_verify: None,
            }),
            convergence_state: Some(NativeGraphConvergenceState {
                current_iteration: 1,
                max_iterations: 3,
                total_max_iterations: 3,
                stop_on_stagnation: true,
                phase: "launching_gate".into(),
                escalation_tier: 0,
                tier_escalated: false,
                escalated_from_reason: None,
                producer_task_id: Some("task-prod-1".into()),
                prior_producer_task_ids: vec![],
                producer_expected_round: 1,
                verifier_task_id: None,
                last_producer_commit: Some(valid_sha.into()),
                last_blocking_fingerprint: None,
                seen_commits: vec![valid_sha.into()],
                seen_blocking_fingerprints: vec![],
                gate_runs: 0,
                gate_failures: 0,
                gate_saved_verifier_calls: 0,
                stagnation_saved_iterations: 0,
                metrics_recorded: false,
                outcome: None,
                iterations: vec![mk_test_iter(
                    1,
                    0,
                    "task-prod-1",
                    1,
                    Some(valid_sha.into()),
                    None,
                )],
                escalation_candidates: vec![],
                winning_candidate_id: None,
                candidates_cancelled: 0,
                verifier_start_retries: 0,
                verifier_capacity_waits: 0,
                verifier_retry_after: None,
                verifier_exhausted_families: Vec::new(),
                gate_transient_retries: 0,
                gate_retry_after: None,
                pre_verify_completed_iteration: 0,
                pre_verify_active: false,
            }),
            map: None,
            map_state: None,
            state: "running".into(),
            task_id: Some("task-prod-1".into()),
            error: None,
            error_detail: None,
            result_excerpt: None,
            factual_summary: None,
            started_at: Some(100),
            finished_at: None,
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
        };
        apply_gate_result(
            &mut step,
            crate::deterministic_gate::GateExecOutput {
                passed: false,
                exit_code: None,
                timed_out: false,
                duration_ms: 42,
                output_excerpt: String::new(),
                unavailable_reason: Some(
                    "gate_worktree_dirty: des modifications non commitées subsistent".into(),
                ),
            },
            110,
        );
        assert_eq!(step.state, "running");
        let cs = step.convergence_state.as_ref().unwrap();
        assert_eq!(cs.phase, "pending_produce");
        assert_eq!(cs.current_iteration, 2);
        assert_eq!(cs.gate_failures, 1);
        assert!(
            cs.iterations[0]
                .blocking_points
                .iter()
                .any(|p| p.contains("git commit"))
        );

        // Si le producteur rend une 2e fois un worktree sale -> stagnation bornée
        step.convergence_state
            .as_mut()
            .unwrap()
            .iterations
            .push(mk_test_iter(
                2,
                0,
                "task-prod-1",
                2,
                Some(valid_sha.into()),
                None,
            ));
        apply_gate_result(
            &mut step,
            crate::deterministic_gate::GateExecOutput {
                passed: false,
                exit_code: None,
                timed_out: false,
                duration_ms: 45,
                output_excerpt: String::new(),
                unavailable_reason: Some("gate_worktree_dirty: encore sale".into()),
            },
            130,
        );
        assert_eq!(step.state, "failed");
        assert_eq!(
            step.convergence_state.as_ref().unwrap().outcome.as_deref(),
            Some("stagnated")
        );

        // 6) Fallback orthogonal : clés de requête bornées <= 128 octets et filtre des codes de refus
        let long_req = "a".repeat(128);
        let fb_id = fallback_request_id(&long_req);
        assert!(fb_id.len() <= 128);
        assert_ne!(fb_id, long_req);
        assert!(is_orthogonal_fallback_refusal("provider_quota_exhausted"));
        assert!(is_orthogonal_fallback_refusal(
            "routing_candidate_unavailable"
        ));
        assert!(is_orthogonal_fallback_refusal("model_unavailable"));
        assert!(!is_orthogonal_fallback_refusal(
            "workspace_base_unavailable"
        ));
        assert!(!is_orthogonal_fallback_refusal("admission_pending"));
    }

    #[test]
    fn spec382_repeated_commit_after_gate_failure_reruns_gate_before_stagnating() {
        let sha = "bcc6e4398e5e4cb6a751e80592ecdf3264a50eab";
        let mut step = NativeGraphStepRecord {
            step_id: "fix_ux".into(),
            depends_on: vec![],
            base_from_step: None,
            origin_base_commit: None,
            pass_dependency_results: true,
            when: GraphStepCondition::AllSucceeded,
            when_outcomes: vec![],
            model_tier: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            blackboard_reads: vec![],
            blackboard_writes: vec![],
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            metrics_recorded: false,
            delegation: sample_auto("impl"),
            convergence: Some(GraphConvergenceLoop {
                verify: sample_auto("verify"),
                max_iterations: 4,
                different_provider: true,
                stop_on_stagnation: true,
                gate: Some(bridget_transport::protocol::GraphDeterministicGate {
                    argv: vec!["node".into(), "--test".into()],
                    timeout_secs: 60,
                }),
                escalation: None,
                pre_verify: None,
            }),
            convergence_state: Some(NativeGraphConvergenceState {
                current_iteration: 2,
                max_iterations: 4,
                total_max_iterations: 4,
                stop_on_stagnation: true,
                phase: "producing".into(),
                escalation_tier: 0,
                tier_escalated: false,
                escalated_from_reason: None,
                producer_task_id: Some("prod-1".into()),
                prior_producer_task_ids: vec![],
                producer_expected_round: 2,
                verifier_task_id: None,
                last_producer_commit: Some(sha.into()),
                last_blocking_fingerprint: Some("fp-missing-node-addon".into()),
                seen_commits: vec![sha.into()],
                seen_blocking_fingerprints: vec!["fp-missing-node-addon".into()],
                gate_runs: 1,
                gate_failures: 1,
                gate_saved_verifier_calls: 1,
                stagnation_saved_iterations: 0,
                metrics_recorded: false,
                outcome: None,
                iterations: vec![
                    {
                        let mut it1 = mk_test_iter(1, 0, "prod-1", 1, Some(sha.into()), None);
                        it1.gate_passed = Some(false);
                        it1.verdict = Some("gate_failed".into());
                        it1
                    },
                    mk_test_iter(2, 0, "prod-1", 2, None, None),
                ],
                escalation_candidates: vec![],
                winning_candidate_id: None,
                candidates_cancelled: 0,
                verifier_start_retries: 0,
                verifier_capacity_waits: 0,
                verifier_retry_after: None,
                verifier_exhausted_families: Vec::new(),
                gate_transient_retries: 0,
                gate_retry_after: None,
                pre_verify_completed_iteration: 0,
                pre_verify_active: false,
            }),
            map: None,
            map_state: None,
            state: "running".into(),
            task_id: Some("prod-1".into()),
            error: None,
            error_detail: None,
            result_excerpt: None,
            factual_summary: None,
            started_at: Some(100),
            finished_at: None,
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
        };

        // L'itération précédente a échoué à la porte (ex. binaire ignoré par Git absent) :
        // même commit sur itération 2 -> on relance d'abord la porte déterministe à 0 jeton.
        apply_producer_iteration_result(
            &mut step,
            2,
            Some(sha.into()),
            Some("binaire copié, 37/37 verts".into()),
            json!({"commit": sha}),
            200,
        );
        assert_eq!(step.state, "running");
        assert_eq!(
            step.convergence_state.as_ref().unwrap().phase,
            "pending_gate"
        );

        // Si la porte passe maintenant -> bascule vers pending_verify !
        apply_gate_result(
            &mut step,
            crate::deterministic_gate::GateExecOutput {
                passed: true,
                exit_code: Some(0),
                timed_out: false,
                duration_ms: 420,
                output_excerpt: "37/37 ok".into(),
                unavailable_reason: None,
            },
            210,
        );
        assert_eq!(step.state, "running");
        assert_eq!(
            step.convergence_state.as_ref().unwrap().phase,
            "pending_verify"
        );
    }

    #[test]
    fn pre_timeout_lead_and_compact_parent_notice_and_graph_handoff() {
        // 1) Fenêtre de pré-alerte douce avant timeout (Priorité 1)
        assert_eq!(crate::delegation::pre_timeout_warning_lead_secs(120), None);
        assert_eq!(crate::delegation::pre_timeout_warning_lead_secs(299), None);
        assert_eq!(
            crate::delegation::pre_timeout_warning_lead_secs(300),
            Some(100)
        );
        assert_eq!(
            crate::delegation::pre_timeout_warning_lead_secs(1800),
            Some(180)
        );
        assert_eq!(
            crate::delegation::pre_timeout_warning_lead_secs(3600),
            Some(300)
        );
        assert_eq!(
            crate::delegation::pre_timeout_warning_lead_secs(14400),
            Some(300)
        );
        let warn_msg = crate::delegation::format_pre_timeout_warning("task-42", 240);
        assert!(warn_msg.contains("git commit"));
        assert!(warn_msg.contains("task-42"));

        // 2) Compaction d'un avis parent volumineux avec persistance sur disque (Priorité 2)
        let dir =
            std::env::temp_dir().join(format!("bridget-test-handoff-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("bridget.db");
        let short = "court résultat ok";
        assert_eq!(
            super::native_delegation::persist_and_compact_parent_notice(
                &db_path,
                "t-short.md",
                "hdr",
                "ftr",
                short
            ),
            short
        );
        let big = "Ligne détaillée de rapport d'exécution.\n".repeat(400);
        assert!(big.len() > 10_000);
        let compacted = super::native_delegation::persist_and_compact_parent_notice(
            &db_path,
            "t-big-r1.md",
            "[Bridget : synthèse compacte] task_id=t-big",
            "bridget_task_status(task_id=\"t-big\")",
            &big,
        );
        assert!(compacted.len() <= 2048, "len={}", compacted.len());
        let saved = dir.join("task-results").join("t-big-r1.md");
        assert!(saved.is_file());
        assert_eq!(std::fs::read_to_string(&saved).unwrap(), big);

        // 3) Passation spécialiste en fin de graphe : skipped_state et refused (Priorité 4)
        let mut graph = NativeGraphRecord {
            graph_id: "g-handoff-test".into(),
            owner: "owner-1".into(),
            owner_instance: "inst-1".into(),
            request_id: "req-h1".into(),
            title: Some("Lot 2D".into()),
            roadmap_ref: None,
            bridget_build_id: "test-build".into(),
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            budget_usage: NativeGraphBudgetUsage::default(),
            on_complete_handoff: Some(GraphSpecialistHandoff {
                role_id: "role-mep-inexistant".into(),
                project_id: None,
                message: Some("Mettre en production".into()),
                include_blackboard: true,
                include_commits: true,
                on_states: vec!["completed".into()],
            }),
            handoff_receipt: None,
            on_approve_land: None,
            land_receipt: None,
            blackboard: BTreeMap::new(),
            state: "failed".into(),
            topological_order: vec!["dev".into()],
            steps: vec![],
            attested_permissions: None,
            parent_thread: None,
            communication_project: None,
            notice_sent: false,
            canonical: vec![],
            created_at: 100,
            updated_at: 100,
        };
        let config = DaemonConfig {
            db_path: db_path.clone(),
            socket_path: dir.join("bridget.sock"),
            ..DaemonConfig::default()
        };
        let (tx, _rx) = std::sync::mpsc::channel();
        let mut st = DaemonState::new(&config, tx).unwrap();
        let mut controls = Vec::new();
        assert!(maybe_dispatch_graph_handoff(
            &mut st,
            &mut graph,
            200,
            &mut controls
        ));
        assert_eq!(
            graph.handoff_receipt.as_ref().unwrap().status,
            "skipped_state"
        );

        // Si le graphe est `completed` mais le rôle n'a pas de spécialiste -> refused factuel.
        graph.state = "completed".into();
        graph.handoff_receipt = None;
        assert!(maybe_dispatch_graph_handoff(
            &mut st,
            &mut graph,
            210,
            &mut controls
        ));
        let receipt = graph.handoff_receipt.as_ref().unwrap();
        assert_eq!(receipt.status, "refused");
        assert_eq!(receipt.reason.as_deref(), Some("role_not_found"));
        let summary = format_graph_summary_message(&graph);
        assert!(summary.contains("Passation spécialiste (`role-mep-inexistant`) : refused"));
        let view = graph_view(&graph);
        assert_eq!(view["handoff_receipt"]["status"], "refused");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn normalize_engine_family_handles_absolute_paths_and_verdict_reason_truncates_cleanly() {
        assert_eq!(
            super::native_delegation::normalize_engine_family("/home/moi/.local/bin/codex-pro"),
            "codex"
        );
        assert_eq!(
            super::native_delegation::normalize_engine_family("/usr/local/bin/claude"),
            "claude"
        );
        assert_eq!(
            super::native_delegation::normalize_engine_family("/Users/moi/.local/bin/agy"),
            "antigravity"
        );
        assert_eq!(
            super::native_delegation::normalize_engine_family("/Users/moi/.local/bin/gclaude"),
            "glm"
        );

        let reason_900 = format!(
            "Tous les 231 tests Rust passent, {}",
            "le comportement vérifié reste conforme aux budgets attendus. ".repeat(14)
        );
        assert!(reason_900.len() > 700 && reason_900.len() < 1500);
        let verdict = parse_convergence_verdict(
            &serde_json::json!({"verdict": "approve", "reason": reason_900}).to_string(),
        );
        match verdict {
            ParsedVerdict::Approve { reason } => assert_eq!(reason, reason_900.trim()),
            other => panic!("approve attendu, reçu {other:?}"),
        }

        let long_reason =
            "Motif très détaillé de contre-revue avec preuves et SHA 324398cf. ".repeat(35);
        assert!(long_reason.chars().count() > MAX_VERIFIER_REASON_CHARS);
        let truncated = truncate_reason_clean(&long_reason, MAX_VERIFIER_REASON_CHARS);
        assert!(truncated.chars().count() <= MAX_VERIFIER_REASON_CHARS);
        assert!(truncated.ends_with('…'));
    }

    #[test]
    fn base_from_step_validation_and_multi_hop_commit_chaining() {
        let base_m0 = "1".repeat(40);
        let commit_a = "2".repeat(40);
        let commit_b = "3".repeat(40);

        let mut step_a = sample_step("vague3a", &[], "lot A");
        step_a.delegation.expected_base_commit = Some(base_m0.clone());
        step_a.delegation.workspace = Some(WorkspaceRequest::Worktree {
            base_ref: None,
            branch: None,
        });

        let mut step_b = sample_step("vague3b", &["vague3a"], "lot B");
        step_b.base_from_step = Some("vague3a".into());
        step_b.delegation.expected_base_commit = None;
        step_b.delegation.workspace = Some(WorkspaceRequest::Worktree {
            base_ref: None,
            branch: None,
        });

        let mut step_c = sample_step("vague3c", &["vague3b"], "lot C");
        step_c.base_from_step = Some("vague3b".into());
        step_c.delegation.expected_base_commit = None;
        step_c.delegation.workspace = Some(WorkspaceRequest::Worktree {
            base_ref: None,
            branch: None,
        });

        let req = DelegateGraphRequest {
            request_id: "g-chain-ok".into(),
            title: Some("Chaînage A -> B -> C".into()),
            roadmap_ref: None,
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            on_complete_handoff: None,
            steps: vec![step_a.clone(), step_b.clone(), step_c.clone()],
            on_approve_land: None,
        };
        let order = validate_and_order_graph(&req).expect("chaînage base_from_step valide");
        assert_eq!(order, vec!["vague3a", "vague3b", "vague3c"]);

        // Refus si base_from_step n'est pas dans depends_on.
        let mut bad_dep = step_b.clone();
        bad_dep.depends_on = vec![];
        let mut bad_req = req.clone();
        bad_req.steps = vec![step_a.clone(), bad_dep];
        assert!(validate_and_order_graph(&bad_req).is_err());

        // Refus si workspace='shared'.
        let mut bad_ws = step_b.clone();
        bad_ws.delegation.workspace = Some(WorkspaceRequest::Shared {});
        bad_req.steps = vec![step_a.clone(), bad_ws];
        assert!(validate_and_order_graph(&bad_req).is_err());

        // Résolution multi-sauts A -> B -> C : C hérite du commit_b tout en conservant base_m0 comme origin_base_commit.
        let dir = std::env::temp_dir().join(format!(
            "bridget-graph-chain-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store = crate::delegation::DelegationStore::open(&dir.join("test.db")).unwrap();
        let mut rec_a = NativeGraphStepRecord {
            step_id: "vague3a".into(),
            depends_on: vec![],
            base_from_step: None,
            origin_base_commit: Some(base_m0.clone()),
            pass_dependency_results: true,
            when: GraphStepCondition::AllSucceeded,
            when_outcomes: vec![],
            model_tier: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            blackboard_reads: vec![],
            blackboard_writes: vec![],
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            metrics_recorded: false,
            delegation: step_a.delegation.clone(),
            convergence: None,
            convergence_state: None,
            map: None,
            map_state: None,
            state: "completed".into(),
            task_id: None,
            error: None,
            error_detail: None,
            result_excerpt: None,
            factual_summary: Some(serde_json::json!({"git": {"head_commit": commit_a}})),
            started_at: Some(1),
            finished_at: Some(2),
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
        };
        let mut rec_b = rec_a.clone();
        rec_b.step_id = "vague3b".into();
        rec_b.depends_on = vec!["vague3a".into()];
        rec_b.base_from_step = Some("vague3a".into());
        rec_b.origin_base_commit = None; // Vérifier que la remontée jusqu'à A retrouve bien base_m0.
        rec_b.delegation = step_b.delegation.clone();
        rec_b.factual_summary = Some(serde_json::json!({"git": {"head_commit": commit_b}}));

        let mut del_c = step_c.delegation.clone();
        let (resolved_commit, resolved_origin, _ps) = resolve_step_base_from_parent(
            &[rec_a.clone(), rec_b.clone()],
            &store,
            "owner-1",
            "vague3c",
            "vague3b",
            &mut del_c,
        )
        .expect("résolution chaîne B -> C");
        assert_eq!(resolved_commit, commit_b);
        assert_eq!(resolved_origin.as_deref(), Some(base_m0.as_str()));
        assert_eq!(
            del_c.expected_base_commit.as_deref(),
            Some(commit_b.as_str())
        );
        assert_eq!(
            del_c.workspace,
            Some(WorkspaceRequest::Worktree {
                base_ref: Some(commit_b.clone()),
                branch: None,
            })
        );

        // Si l'étape parente n'a aucun head_commit, refus explicite.
        rec_a.factual_summary = None;
        let mut del_b = step_b.delegation.clone();
        let err = resolve_step_base_from_parent(
            &[rec_a],
            &store,
            "owner-1",
            "vague3b",
            "vague3a",
            &mut del_b,
        )
        .unwrap_err();
        assert!(err.contains("base_from_step_commit_missing"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn verifier_git_diff_section_formats_commits_gate_stat_patch_and_respects_max_task_bytes() {
        let base = "a".repeat(40);
        let head = "b".repeat(40);
        let commits = vec![crate::delegation::WorkspaceCommit {
            sha: head.clone(),
            subject: "feat(noyau): budget trimestriel".into(),
        }];
        let section = format_verifier_git_diff_section(
            Some(&base),
            &head,
            &commits,
            Some("PASS (exit=0) — `cargo test --locked`"),
            Some(
                " crates/parix-noyau/src/lib.rs | 12 ++++++++----\n 1 file changed, 8 insertions(+), 4 deletions(-)",
            ),
            Some(
                "diff --git a/crates/parix-noyau/src/lib.rs b/crates/parix-noyau/src/lib.rs\n+pub fn budget() -> u64 { 42 }",
            ),
        );
        assert!(section.contains("aaaaaaaaaaaa..bbbbbbbbbbbb"), "{section}");
        assert!(
            section.contains("feat(noyau): budget trimestriel"),
            "{section}"
        );
        assert!(section.contains("PASS (exit=0)"), "{section}");
        assert!(
            section.contains("crates/parix-noyau/src/lib.rs"),
            "{section}"
        );
        assert!(
            section.contains("+pub fn budget() -> u64 { 42 }"),
            "{section}"
        );

        // Vérifier que l'ajout en pied ne dépasse jamais MAX_TASK_BYTES et préserve le préfixe invariant.
        let prefix = "## Contrat de verdict fermé\nConsigne stable.";
        let mut prompt = prefix.to_string();
        append_bounded_task_section(&mut prompt, &section);
        assert!(prompt.starts_with(prefix));
        assert!(prompt.contains("+pub fn budget() -> u64 { 42 }"));
        assert!(prompt.len() <= MAX_TASK_BYTES);

        let huge = format!("\n{}", "x".repeat(MAX_TASK_BYTES + 4096));
        let mut big_prompt = prefix.to_string();
        append_bounded_task_section(&mut big_prompt, &huge);
        assert!(big_prompt.starts_with(prefix));
        assert!(big_prompt.len() <= MAX_TASK_BYTES);
        assert!(big_prompt.contains("[diff tronqué"));

        // Vérifier le cas réel d'un dépôt Git local via execute_gate_in_dir (0 jeton).
        let dir = std::env::temp_dir().join(format!(
            "bridget-verifier-diff-git-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let run = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .current_dir(&dir)
                .env("GIT_AUTHOR_NAME", "Test")
                .env("GIT_AUTHOR_EMAIL", "test@example.com")
                .env("GIT_COMMITTER_NAME", "Test")
                .env("GIT_COMMITTER_EMAIL", "test@example.com")
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?}: {:?}", out);
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        run(&["init", "-q"]);
        std::fs::write(dir.join("lib.rs"), "pub fn v() -> i32 { 1 }\n").unwrap();
        run(&["add", "."]);
        run(&["commit", "-qm", "base"]);
        let sha_base = run(&["rev-parse", "HEAD"]);
        std::fs::write(dir.join("lib.rs"), "pub fn v() -> i32 { 2 }\n").unwrap();
        run(&["add", "."]);
        run(&["commit", "-qm", "change"]);
        let sha_head = run(&["rev-parse", "HEAD"]);

        let range = format!("{sha_base}..{sha_head}");
        let stat = crate::deterministic_gate::execute_gate_in_dir(
            &dir,
            &sha_head,
            &[
                "git".into(),
                "diff".into(),
                "--stat".into(),
                "--no-color".into(),
                range.clone(),
            ],
            15,
        );
        assert!(stat.passed, "{stat:?}");
        assert!(stat.output_excerpt.contains("lib.rs"), "{stat:?}");

        let patch = crate::deterministic_gate::execute_gate_in_dir(
            &dir,
            &sha_head,
            &[
                "git".into(),
                "diff".into(),
                "--no-color".into(),
                "--unified=3".into(),
                range,
            ],
            15,
        );
        assert!(patch.passed, "{patch:?}");
        assert!(
            patch.output_excerpt.contains("-pub fn v() -> i32 { 1 }"),
            "{patch:?}"
        );
        assert!(
            patch.output_excerpt.contains("+pub fn v() -> i32 { 2 }"),
            "{patch:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec398_gate_revision_prompt_distinguishes_missing_prerequisite_from_code_defect() {
        let gate_rev = build_producer_revision_task(
            "fix_jalon1_raccord",
            0,
            2,
            3,
            "porte déterministe en échec (code Some(1), 3344 ms)",
            &["Error: MODULE_NOT_FOUND".into()],
            "Consigne",
            false,
            true,
        );
        assert!(gate_rev.contains("prérequis d’environnement"), "{gate_rev}");
        assert!(gate_rev.contains("commit factice"), "{gate_rev}");

        let verify_rev = build_producer_revision_task(
            "fix_jalon1_raccord",
            0,
            2,
            3,
            "revise",
            &["fixer assertion".into()],
            "Consigne",
            false,
            false,
        );
        assert!(
            verify_rev.contains("produis un nouveau commit"),
            "{verify_rev}"
        );
    }

    #[test]
    fn spec398_repeated_node_test_gate_failure_stops_on_stagnation_at_iteration_2() {
        let sha = "03ae7d706eabc8d71b289a731a70e884ec00c782";
        let mut step = NativeGraphStepRecord {
            step_id: "fix_jalon1_raccord".into(),
            depends_on: vec![],
            base_from_step: None,
            origin_base_commit: None,
            pass_dependency_results: true,
            when: GraphStepCondition::AllSucceeded,
            when_outcomes: vec![],
            model_tier: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            blackboard_reads: vec![],
            blackboard_writes: vec![],
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            metrics_recorded: false,
            delegation: sample_auto("impl"),
            convergence: Some(GraphConvergenceLoop {
                verify: sample_auto("verify"),
                max_iterations: 3,
                different_provider: true,
                stop_on_stagnation: true,
                gate: Some(bridget_transport::protocol::GraphDeterministicGate {
                    argv: vec!["node".into(), "--test".into()],
                    timeout_secs: 180,
                }),
                escalation: None,
                pre_verify: None,
            }),
            convergence_state: Some(NativeGraphConvergenceState {
                current_iteration: 1,
                max_iterations: 3,
                total_max_iterations: 3,
                stop_on_stagnation: true,
                phase: "producing".into(),
                escalation_tier: 0,
                tier_escalated: false,
                escalated_from_reason: None,
                producer_task_id: Some("prod-1".into()),
                prior_producer_task_ids: vec![],
                producer_expected_round: 1,
                verifier_task_id: None,
                last_producer_commit: None,
                last_blocking_fingerprint: None,
                seen_commits: vec![],
                seen_blocking_fingerprints: vec![],
                gate_runs: 0,
                gate_failures: 0,
                gate_saved_verifier_calls: 0,
                stagnation_saved_iterations: 0,
                metrics_recorded: false,
                outcome: None,
                iterations: vec![mk_test_iter(1, 0, "prod-1", 1, None, None)],
                escalation_candidates: vec![],
                winning_candidate_id: None,
                candidates_cancelled: 0,
                verifier_start_retries: 0,
                verifier_capacity_waits: 0,
                verifier_retry_after: None,
                verifier_exhausted_families: Vec::new(),
                gate_transient_retries: 0,
                gate_retry_after: None,
                pre_verify_completed_iteration: 0,
                pre_verify_active: false,
            }),
            map: None,
            map_state: None,
            state: "running".into(),
            task_id: Some("prod-1".into()),
            error: None,
            error_detail: None,
            result_excerpt: None,
            factual_summary: None,
            started_at: Some(100),
            finished_at: None,
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
        };

        let run1_out = format!(
            "{}ℹ tests 41\nℹ pass 34\nℹ fail 7\nℹ duration_ms 3252.421209\n{}    at (file:///repo/.worktre\n[sortie tronquée]",
            "✔ ok (0.245ms)\n".repeat(100),
            "Error: Noyau Rust indisponible MODULE_NOT_FOUND\n".repeat(80),
        );
        let run2_out = format!(
            "{}ℹ tests 41\nℹ pass 34\nℹ fail 7\nℹ duration_ms 3311.023375\n{}    at (file:///repo/.worktrees/bc\n[sortie tronquée]",
            "✔ ok (12.345678ms)\n".repeat(100),
            "Error: Noyau Rust indisponible MODULE_NOT_FOUND\n".repeat(80),
        );

        // Itération 1 : producteur commite `sha`, la porte échoue sur prérequis absent.
        apply_producer_iteration_result(
            &mut step,
            1,
            Some(sha.into()),
            Some("commit fait".into()),
            json!({"commit": sha}),
            150,
        );
        apply_gate_result(
            &mut step,
            crate::deterministic_gate::GateExecOutput {
                passed: false,
                exit_code: Some(1),
                timed_out: false,
                duration_ms: 3344,
                output_excerpt: run1_out,
                unavailable_reason: None,
            },
            160,
        );
        assert_eq!(step.state, "running");
        assert_eq!(
            step.convergence_state.as_ref().unwrap().current_iteration,
            2
        );

        // Itération 2 : le producteur constate le blocage et garde `sha`.
        step.convergence_state
            .as_mut()
            .unwrap()
            .iterations
            .push(mk_test_iter(2, 0, "prod-1", 2, None, None));
        apply_producer_iteration_result(
            &mut step,
            2,
            Some(sha.into()),
            Some("blocage prérequis noyau Rust 101".into()),
            json!({"commit": sha}),
            200,
        );
        assert_eq!(
            step.convergence_state.as_ref().unwrap().phase,
            "pending_gate"
        );
        apply_gate_result(
            &mut step,
            crate::deterministic_gate::GateExecOutput {
                passed: false,
                exit_code: Some(1),
                timed_out: false,
                duration_ms: 3380,
                output_excerpt: run2_out,
                unavailable_reason: None,
            },
            210,
        );
        let cs = step.convergence_state.as_ref().unwrap();
        assert_eq!(step.state, "failed");
        assert_eq!(cs.phase, "done");
        assert_eq!(cs.outcome.as_deref(), Some("stagnated"));
        assert_eq!(cs.current_iteration, 2, "aucune itération 3 gaspillée");
        assert!(
            step.error
                .as_deref()
                .is_some_and(|e| e.contains("convergence_stagnated")),
            "{:?}",
            step.error
        );
    }

    #[test]
    fn spec402_convergence_verify_auto_isolates_commit_view_and_inherits_expected_base_commit() {
        let sha_base = "bfa457db44ee4653b64a71b68059f73a6720dd55";
        let sha_prod = "e9ab0d15af6812cba39ccd9fb8aede98f489bf0a";

        let mut step_del = sample_auto("impl");
        step_del.expected_base_commit = Some(sha_base.into());
        step_del.workspace = Some(WorkspaceRequest::Worktree {
            base_ref: Some(sha_base.into()),
            branch: None,
        });

        // 1) Anomalie #1 (graph-f1e660ce) : verify.posture=discovery, verify.workspace=None,
        //    verify.expected_base_commit=sha_base -> doit basculer sur CommitView + sha_prod
        //    pour éviter `routing_candidate_unavailable` sur `shared`.
        let mut verify_discovery = sample_auto("review");
        verify_discovery.posture = Some(SpawnPosture::Discovery);
        verify_discovery.workspace = None;
        verify_discovery.expected_base_commit = Some(sha_base.into());
        prepare_convergence_verify_delegation(
            &step_del,
            None,
            Some(sha_prod),
            &mut verify_discovery,
        );
        assert_eq!(
            verify_discovery.workspace,
            Some(WorkspaceRequest::CommitView {})
        );
        assert_eq!(verify_discovery.posture, Some(SpawnPosture::Discovery));
        assert_eq!(
            verify_discovery.expected_base_commit.as_deref(),
            Some(sha_prod)
        );

        // 2) Anomalie #2 (graph-7465f27a) : verify.expected_base_commit=None et verify.workspace=None
        //    -> hérite automatiquement du commit produit (et à défaut de la base du producteur).
        let mut verify_omitted_ebc = sample_auto("review");
        verify_omitted_ebc.posture = Some(SpawnPosture::Discovery);
        verify_omitted_ebc.workspace = None;
        verify_omitted_ebc.expected_base_commit = None;
        prepare_convergence_verify_delegation(
            &step_del,
            None,
            Some(sha_prod),
            &mut verify_omitted_ebc,
        );
        assert_eq!(
            verify_omitted_ebc.workspace,
            Some(WorkspaceRequest::CommitView {})
        );
        assert_eq!(
            verify_omitted_ebc.expected_base_commit.as_deref(),
            Some(sha_prod)
        );

        // Sans nouveau commit producteur, hérite tout de même de `step_del.expected_base_commit`.
        let mut verify_no_new_commit = sample_auto("review");
        verify_no_new_commit.posture = None;
        verify_no_new_commit.workspace = None;
        verify_no_new_commit.expected_base_commit = None;
        prepare_convergence_verify_delegation(&step_del, None, None, &mut verify_no_new_commit);
        assert_eq!(verify_no_new_commit.posture, Some(SpawnPosture::Discovery));
        assert_eq!(
            verify_no_new_commit.workspace,
            Some(WorkspaceRequest::CommitView {})
        );
        assert_eq!(
            verify_no_new_commit.expected_base_commit.as_deref(),
            Some(sha_base)
        );

        // 3) Vérificateur en posture `development` sans workspace -> worktree isolé épinglé sur sha_prod.
        let mut verify_dev = sample_auto("review-dev");
        verify_dev.posture = Some(SpawnPosture::Development);
        verify_dev.workspace = None;
        verify_dev.expected_base_commit = None;
        prepare_convergence_verify_delegation(&step_del, None, Some(sha_prod), &mut verify_dev);
        assert_eq!(
            verify_dev.workspace,
            Some(WorkspaceRequest::Worktree {
                base_ref: Some(sha_prod.into()),
                branch: None,
            })
        );
        assert_eq!(verify_dev.expected_base_commit.as_deref(), Some(sha_prod));

        // 4) Un workspace `shared` EXPLICITEMENT demandé par l'appelant reste respecté,
        //    tout en héritant `expected_base_commit`.
        let mut verify_explicit_shared = sample_auto("review-shared");
        verify_explicit_shared.posture = Some(SpawnPosture::Discovery);
        verify_explicit_shared.workspace = Some(WorkspaceRequest::Shared {});
        verify_explicit_shared.expected_base_commit = None;
        prepare_convergence_verify_delegation(
            &step_del,
            None,
            Some(sha_prod),
            &mut verify_explicit_shared,
        );
        assert_eq!(
            verify_explicit_shared.workspace,
            Some(WorkspaceRequest::Shared {})
        );
        assert_eq!(
            verify_explicit_shared.expected_base_commit.as_deref(),
            Some(sha_prod)
        );

        // 5) Étape hors Git (aucun commit ni base) : aucun workspace ni SHA inventé.
        let non_git_step = sample_auto("doc");
        let mut verify_non_git = sample_auto("review-doc");
        verify_non_git.posture = Some(SpawnPosture::Discovery);
        verify_non_git.workspace = None;
        verify_non_git.expected_base_commit = None;
        prepare_convergence_verify_delegation(&non_git_step, None, None, &mut verify_non_git);
        assert_eq!(verify_non_git.workspace, None);
        assert_eq!(verify_non_git.expected_base_commit, None);
    }

    #[test]
    fn spec402_cancelled_task_error_distinguishes_human_lineage_cancel() {
        let dir = std::env::temp_dir().join(format!("bridget-spec402-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("bridget.db");
        let store = crate::delegation::DelegationStore::open(&db_path).unwrap();
        assert_eq!(
            cancelled_task_error(&store, "task-ordinary", "task_cancelled"),
            "task_cancelled"
        );
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute(
            "INSERT INTO native_delegation_cancel_receipts(root,request_id,task_id,receipt) VALUES('parent-1','req-stop-1','task-human','{\"status\":\"cancelling\"}')",
            [],
        )
        .unwrap();
        let err = cancelled_task_error(&store, "task-human", "task_cancelled");
        assert!(err.starts_with("task_cancelled_by_human_lineage:"), "{err}");
        assert!(err.contains("bridget lineage cancel"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec403_round2_missing_git_report_never_reuses_round1_commit_for_gate() {
        let sha_r1 = "05aa2b8979a3f03c25a4d4dae34620fef83afe0d";
        let mut step = NativeGraphStepRecord {
            step_id: "lot_1a2_hygiene_ram".into(),
            depends_on: vec![],
            base_from_step: None,
            origin_base_commit: None,
            pass_dependency_results: true,
            when: GraphStepCondition::AllSucceeded,
            when_outcomes: vec![],
            model_tier: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            blackboard_reads: vec![],
            blackboard_writes: vec![],
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            metrics_recorded: false,
            delegation: sample_auto("impl"),
            map: None,
            map_state: None,
            convergence: Some(GraphConvergenceLoop {
                verify: sample_auto("verify"),
                max_iterations: 3,
                different_provider: true,
                stop_on_stagnation: true,
                gate: Some(bridget_transport::protocol::GraphDeterministicGate {
                    argv: vec!["node".into(), "--test".into()],
                    timeout_secs: 120,
                }),
                escalation: None,
                pre_verify: None,
            }),
            convergence_state: Some(NativeGraphConvergenceState {
                current_iteration: 1,
                max_iterations: 3,
                total_max_iterations: 3,
                stop_on_stagnation: true,
                phase: "producing".into(),
                escalation_tier: 0,
                tier_escalated: false,
                escalated_from_reason: None,
                producer_task_id: Some("cb192ea4".into()),
                prior_producer_task_ids: vec![],
                producer_expected_round: 1,
                verifier_task_id: None,
                last_producer_commit: None,
                last_blocking_fingerprint: None,
                seen_commits: vec![],
                seen_blocking_fingerprints: vec![],
                gate_runs: 0,
                gate_failures: 0,
                gate_saved_verifier_calls: 0,
                stagnation_saved_iterations: 0,
                metrics_recorded: false,
                outcome: None,
                iterations: vec![mk_test_iter(1, 0, "cb192ea4", 1, None, None)],
                escalation_candidates: vec![],
                winning_candidate_id: None,
                candidates_cancelled: 0,
                verifier_start_retries: 0,
                verifier_capacity_waits: 0,
                verifier_retry_after: None,
                verifier_exhausted_families: Vec::new(),
                gate_transient_retries: 0,
                gate_retry_after: None,
                pre_verify_completed_iteration: 0,
                pre_verify_active: false,
            }),
            state: "running".into(),
            task_id: Some("cb192ea4".into()),
            started_at: Some(100),
            finished_at: None,
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
            error: None,
            error_detail: None,
            result_excerpt: None,
            factual_summary: None,
        };

        // Itération 1 : commit attesté -> passe en pending_gate avec sha_r1.
        apply_producer_iteration_result(
            &mut step,
            1,
            Some(sha_r1.into()),
            Some("r1 ok".into()),
            json!({"git": {"report_status": "observed", "head_commit": sha_r1}}),
            120,
        );
        assert_eq!(
            step.convergence_state.as_ref().unwrap().phase,
            "pending_gate"
        );
        assert_eq!(
            step.convergence_state
                .as_ref()
                .unwrap()
                .last_producer_commit
                .as_deref(),
            Some(sha_r1)
        );

        // Itération 2 : le rapport Git est indisponible (head_commit absent).
        // Le contrôleur ne doit JAMAIS relancer la porte avec l'ancien SHA sha_r1.
        {
            let cs = step.convergence_state.as_mut().unwrap();
            cs.current_iteration = 2;
            cs.producer_expected_round = 2;
            cs.phase = "producing".into();
            cs.iterations
                .push(mk_test_iter(2, 0, "cb192ea4", 2, None, None));
        }
        apply_producer_iteration_result(
            &mut step,
            2,
            None,
            Some("r2 ok".into()),
            json!({"git": {"report_status": "unavailable", "head_commit": null}}),
            200,
        );
        let cs = step.convergence_state.as_ref().unwrap();
        assert_eq!(step.state, "failed");
        assert_eq!(cs.phase, "done");
        assert_eq!(cs.outcome.as_deref(), Some("gate_unavailable"));
        assert!(
            step.error.as_deref().is_some_and(
                |e| e.contains("rapport Git indisponible") && e.contains("itération 2")
            ),
            "erreur explicite attendue sans rejeu de l'ancien SHA : {:?}",
            step.error
        );
    }

    #[test]
    fn spec405_prefix_resolution_and_console_url() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-prefix-405-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store = crate::delegation::DelegationStore::open(&dir.join("test.db")).unwrap();
        let mk_graph = |gid: &str, title: &str| NativeGraphRecord {
            graph_id: gid.to_string(),
            owner: "owner-1".to_string(),
            owner_instance: "inst-1".to_string(),
            request_id: format!("req-{gid}"),
            title: Some(title.to_string()),
            roadmap_ref: None,
            bridget_build_id: "test".to_string(),
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            state: "running".to_string(),
            steps: Vec::new(),
            topological_order: Vec::new(),
            blackboard: Default::default(),
            budget: None,
            budget_usage: Default::default(),
            on_complete_handoff: None,
            handoff_receipt: None,
            on_approve_land: None,
            land_receipt: None,
            attested_permissions: None,
            parent_thread: None,
            communication_project: None,
            canonical: Vec::new(),
            created_at: 100,
            updated_at: 200,
            notice_sent: false,
        };
        let g1 = mk_graph("graph-389dcd07aaaaaaaaaaaaaaaaaaaaaaaa", "Perf Lot 9");
        let g2 = mk_graph("graph-aabbccdd111111111111111111111111", "Ambig 1");
        let g3 = mk_graph("graph-aabbccdd222222222222222222222222", "Ambig 2");
        store.save_graph(&g1).unwrap();
        store.save_graph(&g2).unwrap();
        store.save_graph(&g3).unwrap();

        // console_url présent dans graph_view
        let view = graph_view(&g1);
        assert_eq!(
            view["console_url"].as_str(),
            Some(
                "http://127.0.0.1:4747/?view=activity&graph=graph-389dcd07aaaaaaaaaaaaaaaaaaaaaaaa"
            )
        );

        // Résolution unique par préfixe court (avec ou sans "graph-")
        let found1 = resolve_graph_by_id_or_prefix(&store, "graph-389dcd07").unwrap();
        assert_eq!(found1.unwrap().graph_id, g1.graph_id);
        let found2 = resolve_graph_by_id_or_prefix(&store, "389dcd07").unwrap();
        assert_eq!(found2.unwrap().graph_id, g1.graph_id);

        // Préfixe trop court -> None
        assert!(
            resolve_graph_by_id_or_prefix(&store, "graph-389")
                .unwrap()
                .is_none()
        );

        // Préfixe ambigu -> erreur structurée ambiguous_prefix avec candidats
        let err = resolve_graph_by_id_or_prefix(&store, "graph-aabbccdd").unwrap_err();
        assert_eq!(err["code"], "ambiguous_prefix");
        assert_eq!(err["candidates"].as_array().unwrap().len(), 2);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec405_verifier_transient_start_failure_classification_and_retry_bound() {
        assert!(is_transient_verifier_start_failure(Some(
            "remote_start_failed:remote_start:ResourceLimit:cause=preparation_metadata"
        )));
        assert!(is_transient_verifier_start_failure(Some(
            "remote_start_failed"
        )));
        assert!(is_transient_verifier_start_failure(Some(
            "worker_unavailable"
        )));
        assert!(!is_transient_verifier_start_failure(Some(
            "verifier_task_failed"
        )));
        assert!(!is_transient_verifier_start_failure(Some("task_cancelled")));
        assert!(!is_transient_verifier_start_failure(None));
        assert_eq!(MAX_VERIFIER_START_RETRIES, 2);
    }

    #[test]
    fn spec405_find_by_owner_and_request_id_isolates_owner_and_adopts_i2_verify() {
        let dir = std::env::temp_dir().join(format!("bridget-405-adopt-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = DelegationStore::open(&dir.join("bridget.db")).unwrap();

        let i1 = convergence_step_request_id("graph-val", "lot1", 0, 1, "verify");
        let i2 = convergence_step_request_id("graph-val", "lot1", 0, 2, "verify");
        assert_ne!(i1, i2);

        let owner_a = "0caf843a-96fa-49b3-9bac-d4af07097d19";
        let owner_b = "11111111-2222-3333-4444-555555555555";
        let task_id = "8043387f-58b9-4292-88d5-fed3f9693fb8";
        let dummy_payload = serde_json::json!({
            "task_id": task_id,
            "root_owner_agent_id": owner_a,
            "parent_task_id": null,
            "updated_at": 1_800_000_000,
            "started_at": null,
            "completed_at": null,
            "owner": owner_a,
            "owner_instance": "inst-a",
            "origin_owner_instance": "inst-a",
            "parent_execution_id": null,
            "request": {
                "operation": "delegate",
                "machine_id": "cartae",
                "request_id": i2,
                "agent_type": "claude",
                "model": "claude-opus-5-5",
                "task": "verify"
            },
            "state": "queued",
            "definition": {
                "command": "claude",
                "args": [],
                "protocol": "claude_stream_json",
                "digest": "0000000000000000000000000000000000000000000000000000000000000000"
            },
            "mission": "m-405-adopt",
            "child": "child-405-adopt",
            "created_at": 1_800_000_000
        });
        // Vérifier directement l'index `native_delegations_owner_request` via SQL.
        let conn = rusqlite::Connection::open(dir.join("bridget.db")).unwrap();
        conn.execute(
            "INSERT INTO native_delegations (task_id, owner_instance, request_id, canonical, payload, bridget_build_id) VALUES (?1, ?2, ?3, X'00', ?4, '')",
            rusqlite::params![task_id, "inst-a", i2, dummy_payload.to_string()],
        )
        .unwrap();
        drop(conn);

        // Mauvais owner -> None (aucune fuite cross-owner).
        assert!(
            store
                .find_task_id_by_owner_and_request_id(owner_b, &i2)
                .unwrap()
                .is_none()
        );
        // Mauvaise itération -> None.
        assert!(
            store
                .find_task_id_by_owner_and_request_id(owner_a, &i1)
                .unwrap()
                .is_none()
        );
        // Bon (owner, i2) -> retrouve exactement la tâche persistée avant redémarrage !
        assert_eq!(
            store
                .find_task_id_by_owner_and_request_id(owner_a, &i2)
                .unwrap()
                .as_deref(),
            Some(task_id)
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec405_recover_orphaned_launching_steps_unblocks_root_and_dependent_steps() {
        let mut graph = NativeGraphRecord {
            graph_id: "graph-18b0097d".into(),
            owner: "owner-parix".into(),
            owner_instance: "inst-parix".into(),
            request_id: "graph-cite-agents-cycle2".into(),
            title: None,
            roadmap_ref: None,
            bridget_build_id: String::new(),
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            budget_usage: NativeGraphBudgetUsage::default(),
            on_complete_handoff: None,
            handoff_receipt: None,
            on_approve_land: None,
            land_receipt: None,
            blackboard: BTreeMap::new(),
            state: "running".into(),
            topological_order: vec![
                "veille".into(),
                "done_root".into(),
                "dep_orphaned".into(),
                "active_inflight".into(),
            ],
            steps: vec![
                // Étape racine figée en `launching` après redémarrage pendant `create_graph`.
                NativeGraphStepRecord {
                    step_id: "veille".into(),
                    depends_on: vec![],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: true,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: sample_auto("veille"),
                    convergence: None,
                    convergence_state: None,
                    map: None,
                    map_state: None,
                    state: "launching".into(),
                    task_id: None,
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: None,
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
                NativeGraphStepRecord {
                    step_id: "done_root".into(),
                    depends_on: vec![],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: true,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: sample_auto("done_root"),
                    convergence: None,
                    convergence_state: None,
                    map: None,
                    map_state: None,
                    state: "completed".into(),
                    task_id: Some("t-done".into()),
                    error: None,
                    error_detail: None,
                    result_excerpt: Some("ok".into()),
                    factual_summary: None,
                    started_at: Some(1),
                    finished_at: Some(2),
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
                // Étape dépendante figée en `launching` après redémarrage pendant `StepStart`.
                NativeGraphStepRecord {
                    step_id: "dep_orphaned".into(),
                    depends_on: vec!["done_root".into()],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: true,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: sample_auto("dep_orphaned"),
                    convergence: None,
                    convergence_state: None,
                    map: None,
                    map_state: None,
                    state: "launching".into(),
                    task_id: None,
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: None,
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
                // Étape réellement en cours de lancement dans ce processus (clé présente en RAM).
                NativeGraphStepRecord {
                    step_id: "active_inflight".into(),
                    depends_on: vec![],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: true,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: sample_auto("active_inflight"),
                    convergence: None,
                    convergence_state: None,
                    map: None,
                    map_state: None,
                    state: "launching".into(),
                    task_id: None,
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: None,
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
            ],
            attested_permissions: None,
            parent_thread: None,
            communication_project: None,
            notice_sent: false,
            canonical: Vec::new(),
            created_at: 100,
            updated_at: 100,
        };

        // Avant récupération : aucune étape prête (toutes figées en `launching`).
        assert!(ready_waiting_steps(&graph).is_empty());

        let mut active_keys = HashSet::new();
        active_keys.insert("graph-18b0097d:active_inflight:start:1".to_string());

        assert!(recover_orphaned_launching_steps(&mut graph, &active_keys));
        assert_eq!(graph.steps[0].state, "waiting_dependencies");
        assert_eq!(graph.steps[2].state, "waiting_dependencies");
        // L'étape qui possède une clé active en RAM reste intouchée en `launching`.
        assert_eq!(graph.steps[3].state, "launching");

        // `ready_waiting_steps` sélectionne immédiatement la racine `veille` ET la dépendante `dep_orphaned`.
        let ready = ready_waiting_steps(&graph);
        assert_eq!(
            ready,
            vec!["veille".to_string(), "dep_orphaned".to_string()]
        );
        // Idempotent au tick suivant.
        assert!(!recover_orphaned_launching_steps(&mut graph, &active_keys));
    }

    #[test]
    fn spec405_gate_transient_worker_unavailable_retries_bounded_then_recovers_or_fails() {
        assert!(is_transient_gate_unavailable(
            "gate_worker_unavailable: WorkerUnavailable"
        ));
        assert!(is_transient_gate_unavailable(
            "gate_worker_unavailable: StaleConnection (après 4 tentatives)"
        ));
        assert!(is_transient_gate_unavailable(
            "gate_worker_unavailable: ProbeExpired"
        ));
        assert!(!is_transient_gate_unavailable(
            "gate_worktree_dirty: modified"
        ));
        assert!(!is_transient_gate_unavailable(
            "gate_worker_unavailable: Unauthorized"
        ));
        assert!(!is_transient_gate_unavailable(
            "gate_worker_unexpected_response"
        ));

        let mk_step = || NativeGraphStepRecord {
            step_id: "lot4_apl_rust".into(),
            depends_on: vec![],
            base_from_step: None,
            origin_base_commit: None,
            pass_dependency_results: true,
            when: GraphStepCondition::AllSucceeded,
            when_outcomes: Vec::new(),
            model_tier: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            blackboard_reads: Vec::new(),
            blackboard_writes: Vec::new(),
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            metrics_recorded: false,
            delegation: sample_auto("lot4_apl_rust"),
            convergence: None,
            convergence_state: Some(NativeGraphConvergenceState {
                current_iteration: 1,
                max_iterations: 2,
                total_max_iterations: 2,
                stop_on_stagnation: true,
                phase: "launching_gate".into(),
                escalation_tier: 0,
                tier_escalated: false,
                escalated_from_reason: None,
                producer_task_id: Some("prod-1".into()),
                producer_expected_round: 1,
                prior_producer_task_ids: Vec::new(),
                verifier_task_id: None,
                last_producer_commit: Some("3d0d478d".into()),
                seen_commits: vec!["3d0d478d".into()],
                seen_blocking_fingerprints: Vec::new(),
                last_blocking_fingerprint: None,
                gate_runs: 0,
                gate_failures: 0,
                gate_saved_verifier_calls: 0,
                stagnation_saved_iterations: 0,
                metrics_recorded: false,
                outcome: None,
                iterations: vec![],
                escalation_candidates: Vec::new(),
                winning_candidate_id: None,
                candidates_cancelled: 0,
                verifier_start_retries: 0,
                verifier_capacity_waits: 0,
                verifier_retry_after: None,
                verifier_exhausted_families: Vec::new(),
                gate_transient_retries: 0,
                gate_retry_after: None,
                pre_verify_completed_iteration: 0,
                pre_verify_active: false,
            }),
            map: None,
            map_state: None,
            state: "running".into(),
            task_id: Some("prod-1".into()),
            error: None,
            error_detail: None,
            result_excerpt: None,
            factual_summary: None,
            started_at: Some(100),
            finished_at: None,
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
        };

        let transient_out = || crate::deterministic_gate::GateExecOutput {
            passed: false,
            exit_code: None,
            timed_out: false,
            duration_ms: 0,
            output_excerpt: String::new(),
            unavailable_reason: Some("gate_worker_unavailable: WorkerUnavailable".into()),
        };

        // 1) Deux indisponibilités transitoires -> remise en pending_gate avec backoff, étape toujours running.
        let mut step = mk_step();
        apply_gate_result(&mut step, transient_out(), 1000);
        assert_eq!(step.state, "running");
        let cs = step.convergence_state.as_ref().unwrap();
        assert_eq!(cs.phase, "pending_gate");
        assert_eq!(cs.gate_transient_retries, 1);
        assert_eq!(cs.gate_retry_after, Some(1015));
        assert_eq!(cs.gate_runs, 0);

        apply_gate_result(&mut step, transient_out(), 1020);
        assert_eq!(step.state, "running");
        let cs = step.convergence_state.as_ref().unwrap();
        assert_eq!(cs.phase, "pending_gate");
        assert_eq!(cs.gate_transient_retries, 2);
        assert_eq!(cs.gate_retry_after, Some(1050));

        // 2) Au retour du worker, la porte passe -> pending_verify et compteurs remis à zéro.
        apply_gate_result(
            &mut step,
            crate::deterministic_gate::GateExecOutput {
                passed: true,
                exit_code: Some(0),
                timed_out: false,
                duration_ms: 420,
                output_excerpt: "ok".into(),
                unavailable_reason: None,
            },
            1055,
        );
        assert_eq!(step.state, "running");
        let cs = step.convergence_state.as_ref().unwrap();
        assert_eq!(cs.phase, "pending_verify");
        assert_eq!(cs.gate_transient_retries, 0);
        assert_eq!(cs.gate_retry_after, None);

        // 3) Si le worker reste indisponible au-delà du plafond (3e échec), échec fail-closed propre.
        let mut step_fail = mk_step();
        apply_gate_result(&mut step_fail, transient_out(), 2000);
        apply_gate_result(&mut step_fail, transient_out(), 2020);
        apply_gate_result(&mut step_fail, transient_out(), 2060);
        assert_eq!(step_fail.state, "failed");
        assert!(
            step_fail
                .error
                .as_deref()
                .unwrap_or("")
                .starts_with("convergence_gate_unavailable:")
        );
    }

    #[test]
    fn cancelled_graph_notice_is_store_only_without_waking_parent() {
        assert_eq!(
            graph_terminal_notice_intent("cancelled"),
            Some(bridget_core::MessageIntent::StoreOnly)
        );
        assert_eq!(graph_terminal_notice_intent("completed"), None);
        assert_eq!(graph_terminal_notice_intent("failed"), None);
    }

    #[test]
    fn inc640487fb_element_de_map_jamais_demarre_est_remis_en_file() {
        let spec = GraphMapSpec {
            items: vec!["a".into(), "b".into()],
            max_concurrency: 2,
            reuse_workers: false,
            fail_fast: false,
        };
        let mut delegation = sample_auto("A");
        delegation.request_id = "r:map".into();
        let mut graph: NativeGraphRecord = serde_json::from_value(serde_json::json!({
            "graph_id": "g", "owner": "o", "owner_instance": "i", "request_id": "r",
            "on_failure": "stop_dependents", "notify_policy": "on_graph_done_or_failure",
            "state": "running", "topological_order": ["map"], "steps": [],
            "canonical": [], "created_at": 1, "updated_at": 1
        }))
        .unwrap();
        let mut step: NativeGraphStepRecord = serde_json::from_value(serde_json::json!({
            "step_id": "map", "depends_on": [], "when": "all_succeeded",
            "pass_dependency_results": true, "git_join_only": false,
            "blackboard_reads_injected": 0, "blackboard_writes_applied": 0,
            "metrics_recorded": false, "delegation": delegation, "state": "running"
        }))
        .unwrap();
        let mut ms = init_map_state(&spec);
        ms.items[0].state = "running".into();
        ms.items[0].task_id = Some("t1".into());
        ms.items[0].worker_slot = Some(0);
        ms.worker_slots[0].busy = true;
        step.map_state = Some(ms);
        graph.steps.push(step);
        let mut task =
            crate::delegation::lineage_test_task("t1", "o", "i", "i", "c1", None, "failed", 10);
        task.error = Some("remote_start_failed".into());
        assert!(requeue_map_item_after_start_failure(
            &mut graph, 0, 0, &task, 100
        ));
        let it = &graph.steps[0].map_state.as_ref().unwrap().items[0];
        assert_eq!(
            (it.state.as_str(), it.key_generation, it.retry_after),
            ("pending", 1, Some(130))
        );
        assert!(it.task_id.is_none());
        assert!(!graph.steps[0].map_state.as_ref().unwrap().worker_slots[0].busy);
        // Une mission qui a démarré (ou un autre échec) n'est jamais rejouée.
        task.mission_issued_at = Some(20);
        assert!(!requeue_map_item_after_start_failure(
            &mut graph, 0, 0, &task, 100
        ));
        task.mission_issued_at = None;
        task.error = Some("mission_reply_timeout".into());
        assert!(!requeue_map_item_after_start_failure(
            &mut graph, 0, 0, &task, 100
        ));
    }

    #[test]
    fn inc3cad7fbb_refus_passager_d_un_element_de_map_est_remis_en_file() {
        // task_limit clôt l'admission : clé neuve ; verrou occupé : même clé rejouable.
        assert_eq!(map_item_transient_refusal("task_limit"), Some(true));
        assert_eq!(
            map_item_transient_refusal("project_preparation_source_busy"),
            Some(false)
        );
        assert_eq!(map_item_transient_refusal("provider_quota_exhausted"), None);
        assert_eq!(map_item_new_mode(0), "new");
        assert_eq!(map_item_new_mode(2), "new-g2");
        assert_ne!(
            map_item_request_id("g", "s", 3, &map_item_new_mode(0)),
            map_item_request_id("g", "s", 3, &map_item_new_mode(1))
        );
        // Un élément enregistré avant cette version se relit sans reprise en cours.
        let old: NativeGraphMapItemRecord = serde_json::from_value(serde_json::json!({
            "index": 0, "item": "a", "state": "pending", "expected_round": 1
        }))
        .unwrap();
        assert_eq!(
            (old.admission_retries, old.key_generation, old.retry_after),
            (0, 0, None)
        );
        assert_eq!(
            MAP_ITEM_ADMISSION_RETRY_DELAYS_SECS.iter().sum::<i64>(),
            750
        );
    }

    #[test]
    fn inc_garees_admission_etape_graphe_close_sans_tache_n_est_plus_reprise() {
        let store = DelegationStore::open(std::path::Path::new(":memory:")).unwrap();
        let make = |step_state: &str, task_id: Option<&str>| {
            let mut delegation = sample_auto("A");
            delegation.request_id = "req-g:controles_m1".into();
            NativeGraphRecord {
                graph_id: "graph-garees".into(),
                owner: "owner-g".into(),
                owner_instance: "inst-g".into(),
                request_id: "req-g".into(),
                title: None,
                roadmap_ref: None,
                bridget_build_id: String::new(),
                on_failure: GraphFailurePolicy::StopDependents,
                notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
                budget: None,
                budget_usage: NativeGraphBudgetUsage::default(),
                on_complete_handoff: None,
                handoff_receipt: None,
                on_approve_land: None,
                land_receipt: None,
                blackboard: BTreeMap::new(),
                state: "partial_failure".into(),
                topological_order: vec!["controles_m1".into()],
                steps: vec![NativeGraphStepRecord {
                    step_id: "controles_m1".into(),
                    depends_on: vec![],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: true,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation,
                    convergence: None,
                    convergence_state: None,
                    map: None,
                    map_state: None,
                    state: step_state.into(),
                    task_id: task_id.map(Into::into),
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: Some(10),
                    finished_at: Some(20),
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                }],
                attested_permissions: None,
                parent_thread: None,
                communication_project: None,
                notice_sent: false,
                canonical: b"{}".to_vec(),
                created_at: 1,
                updated_at: 1,
            }
        };
        let closed = |store: &DelegationStore, id: &str| {
            graph_step_closed_without_task(store, "owner-g", id).unwrap()
        };
        store.save_graph(&make("failed", None)).unwrap();
        assert!(closed(&store, "req-g:controles_m1"));
        assert!(!closed(&store, "req-g:autre"));
        assert!(
            !graph_step_closed_without_task(&store, "autre-owner", "req-g:controles_m1").unwrap()
        );
        assert!(!closed(&store, "sans-graphe"));
        store.save_graph(&make("running", None)).unwrap();
        assert!(!closed(&store, "req-g:controles_m1"));
        store.save_graph(&make("failed", Some("tache-1"))).unwrap();
        assert!(!closed(&store, "req-g:controles_m1"));
    }

    #[test]
    fn spec502_cancelled_graph_terminal_notice_stores_via_send_as_and_clears_active_graphs() {
        let (mut st, config) =
            super::super::presence_tests::state_with_registered_agent("spec502-cancel-notice");
        let (writer, _reader) =
            super::super::presence_tests::control_socket("spec502-cancel-notice");
        st.connections.insert("conn-1".into(), writer);
        let owner = "89000000-0000-4000-8000-000000000102".to_string();
        let owner_instance = st.conn_instances["conn-1"].clone();
        let make_graph = |gid: &str, state: &str, notice_sent: bool| NativeGraphRecord {
            graph_id: gid.into(),
            owner: owner.clone(),
            owner_instance: owner_instance.clone(),
            request_id: format!("req-{gid}"),
            title: Some(format!("Graphe {gid}")),
            roadmap_ref: None,
            bridget_build_id: String::new(),
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            budget_usage: NativeGraphBudgetUsage::default(),
            on_complete_handoff: None,
            handoff_receipt: None,
            on_approve_land: None,
            land_receipt: None,
            blackboard: BTreeMap::new(),
            state: state.into(),
            topological_order: vec!["A".into()],
            steps: vec![NativeGraphStepRecord {
                step_id: "A".into(),
                depends_on: vec![],
                base_from_step: None,
                origin_base_commit: None,
                pass_dependency_results: true,
                when: GraphStepCondition::AllSucceeded,
                when_outcomes: Vec::new(),
                model_tier: None,
                owned_paths: Vec::new(),
                merge_from_steps: Vec::new(),
                git_join_only: false,
                joined_commit: None,
                joined_placement: None,
                blackboard_reads: Vec::new(),
                blackboard_writes: Vec::new(),
                blackboard_reads_injected: 0,
                blackboard_writes_applied: 0,
                metrics_recorded: false,
                delegation: sample_auto("A"),
                convergence: None,
                convergence_state: None,
                map: None,
                map_state: None,
                state: state.into(),
                task_id: None,
                error: None,
                error_detail: None,
                result_excerpt: None,
                factual_summary: None,
                started_at: Some(10),
                finished_at: (state != "running").then_some(20),
                start_capacity_waits: 0,
                start_worker_waits: 0,
                start_not_before: None,
            }],
            attested_permissions: None,
            parent_thread: None,
            communication_project: None,
            notice_sent,
            canonical: b"{}".to_vec(),
            created_at: unix_timestamp(),
            updated_at: unix_timestamp(),
        };

        let mut cancelled = make_graph("graph-cancelled-502", "cancelled", false);
        st.delegation_store.save_graph(&cancelled).unwrap();
        let running = make_graph("graph-running-502", "running", false);
        st.delegation_store.save_graph(&running).unwrap();

        // Même avant que la notice du graphe annulé ne soit déposée, le conseil
        // d'orchestration ne doit JAMAIS compter les graphes terminaux (`cancelled`).
        let hint_before = build_graph_orchestration_hint(&st, &running);
        assert!(
            hint_before
                .as_ref()
                .is_none_or(|h| h["kind"] != "bundle_parallel_single_step_graphs"),
            "un graphe annulé ne doit pas être compté comme actif en parallèle : {hint_before:?}"
        );

        // L'envoi de la notice silencieuse (`StoreOnly`) via `send_as` doit désormais
        // réussir (SendInformationV1 négociée) sans aucun réveil (`controls` vide).
        let mut controls = Vec::new();
        assert!(
            maybe_send_graph_terminal_notice(&mut st, &mut cancelled, &mut controls),
            "la notice StoreOnly d'un graphe annulé doit aboutir dès le premier tick"
        );
        assert!(cancelled.notice_sent);
        assert!(
            controls.is_empty(),
            "une notice de graphe annulé ne doit déclencher aucun réveil"
        );
        st.delegation_store.save_graph(&cancelled).unwrap();

        // Après persistance, seul le graphe encore `running` reste dans `active_graphs()`.
        let active = st.delegation_store.active_graphs().unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].graph_id, "graph-running-502");

        let _ = std::fs::remove_file(config.db_path);
    }

    #[test]
    fn spec412q_graph_admission_refusal_exposes_project_checks_and_stage() {
        let refusal = serde_json::json!({
            "status": "refused",
            "code": "project_mapping_unknown",
            "message": "Faire vérifier les correspondances indiquées dans detail.project_checks, sur les machines et à l’étape nommées.",
            "detail": {
                "stage": "candidate_mapping",
                "scope": "this_admission",
                "project_checks": [
                    {"machine_id": "monordinateur", "code": "project_mapping_unknown"}
                ]
            }
        });
        let formatted =
            format_admission_refusal_error(None, &refusal, "project_mapping_unknown", "", 768);
        assert!(formatted.contains("stage=candidate_mapping"), "{formatted}");
        assert!(
            formatted.contains("project_checks=monordinateur:project_mapping_unknown"),
            "{formatted}"
        );
        let detail = extract_admission_error_detail(&refusal).expect("detail preserved");
        assert_eq!(detail["stage"], "candidate_mapping");
        assert_eq!(detail["project_checks"][0]["machine_id"], "monordinateur");
        assert_eq!(
            detail["project_checks"][0]["code"],
            "project_mapping_unknown"
        );
    }

    #[test]
    fn spec436_graph_error_detail_preserves_probe_checks_targets_reasons_and_admission() {
        let large_checks: Vec<Value> = (0..12)
            .map(|i| {
                serde_json::json!({
                    "kind": "candidate",
                    "code": if i == 0 { "workspace_unavailable" } else { "capability_unavailable" },
                    "scope": "candidate_subset",
                    "underlying_cause": "unobserved",
                    "next_action": format!("Verification detaillee #{i} : {}", "texte diagnostic ".repeat(60)),
                    "human_action": "Demander un controle cible."
                })
            })
            .collect();
        let refusal = serde_json::json!({
            "status": "refused",
            "code": "routing_candidate_unavailable",
            "message": "Consultez detail.probe_checks et detail.probe_targets.",
            "detail": {
                "scope": "candidate_subset",
                "cause": "unobserved",
                "probe_stage": "candidate_probe",
                "admission": {"state": "not_recorded"},
                "probe_targets": [
                    {"machine_id": "monordinateur", "kind": "candidate", "code": "workspace_unavailable", "candidates": 53},
                    {"machine_id": "monordinateur", "kind": "candidate", "code": "capability_unavailable", "candidates": 2}
                ],
                "reasons": [
                    {"kind": "candidate", "code": "workspace_unavailable", "candidates": 53},
                    {"kind": "candidate", "code": "capability_unavailable", "candidates": 2}
                ],
                "probe_checks": large_checks,
                "recovery": "Appliquez les verifications de detail.probe_checks.",
                "human_action": "Verifiez la machine demandee.",
                "extra_unneeded": "x".repeat(4000)
            }
        });
        assert!(serde_json::to_string(&refusal["detail"]).unwrap().len() > 12_288);

        let detail = extract_admission_error_detail(&refusal).expect("detail compacte attendu");
        assert_eq!(detail["admission"]["state"], "not_recorded");
        assert_eq!(detail["probe_stage"], "candidate_probe");
        assert_eq!(detail["probe_targets"][0]["machine_id"], "monordinateur");
        assert_eq!(detail["probe_targets"][0]["code"], "workspace_unavailable");
        assert_eq!(detail["reasons"][0]["code"], "workspace_unavailable");
        assert_eq!(detail["probe_checks"].as_array().unwrap().len(), 8);
        assert_eq!(detail["probe_checks"][0]["code"], "workspace_unavailable");
        assert!(detail.get("extra_unneeded").is_none());

        let formatted = format_admission_refusal_error(
            None,
            &refusal,
            "routing_candidate_unavailable",
            "",
            768,
        );
        assert!(
            formatted.contains("probe_targets=monordinateur:workspace_unavailable(53),monordinateur:capability_unavailable(2)"),
            "{formatted}"
        );
    }

    #[test]
    fn spec435_graph_sync_handles_coordinator_restarted_before_prepared() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-graph-restart-prep-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let config = DaemonConfig {
            db_path: dir.join("bridget.db"),
            socket_path: dir.join("bridget.sock"),
            ..DaemonConfig::default()
        };
        let (tx, _rx) = std::sync::mpsc::channel();
        let mut st = DaemonState::new(&config, tx).unwrap();

        let insert_interrupted_task =
            |st: &DaemonState, task_id: &str, req_id: &str, epoch: i64| {
                let mut task = crate::delegation::lineage_test_task(
                    task_id,
                    "owner-revue",
                    "inst-owner",
                    "inst-owner",
                    &format!("child-{task_id}"),
                    None,
                    "queued",
                    100,
                );
                task.request = bridget_transport::protocol::NativeDelegationRequest::Delegate {
                    context: None,
                    request_id: req_id.into(),
                    agent_type: "antigravity-mac".into(),
                    model: "gemini-4-neon-high".into(),
                    effort: None,
                    task: "lot".into(),
                    cwd: "/tmp/revue".into(),
                    posture: Some(bridget_transport::protocol::SpawnPosture::Development),
                    reply_timeout: None,
                    workspace: None,
                    child_requests: None,
                    resume_task_id: None,
                    keep_alive_secs: None,
                    resume_on_limit: Some(false),
                    brief: None,
                    fallback: Vec::new(),
                    machine_id: Some("monordinateur".into()),
                    project_id: Some("auto-revue".into()),
                    quota_fallback_authorized: Some(false),
                };
                task.remote_prepared = false;
                task.child_instance = None;
                task.launch_issued_at = None;
                task.mission_issued_at = None;
                task.remote_placement = Some(bridget_transport::protocol::RemotePlacement {
                    machine_id: "monordinateur".into(),
                    worker_id: "worker-monordinateur".into(),
                    provisioning_revision: 1,
                    project_id: "auto-revue".into(),
                    mapping_revision: 1,
                    origin_host: "monordinateur".into(),
                    origin_cwd: "/tmp/revue".into(),
                    source_root_identity: "git@example:revue.git".into(),
                    relative_cwd: ".".into(),
                    execution_cwd: "/tmp/revue".into(),
                    base_commit: None,
                    definition_digest: "def".into(),
                    permission_digest: "perm".into(),
                });
                let receipt = crate::delegation::AutoAdmissionReceipt {
                    owner: "owner-revue".into(),
                    request_id: req_id.into(),
                    canonical: b"{}".to_vec(),
                    metadata: b"{}".to_vec(),
                    metadata_version: 2,
                    state: crate::delegation::AutoAdmissionState::Admitted,
                    coordinator_epoch: epoch,
                    revision: 1,
                    policy_revision: 1,
                    policy_digest: "a".repeat(64),
                    candidate_id: Some("c001".into()),
                    delegate_canonical: Some(b"{}".to_vec()),
                    mode: Some(crate::delegation::AutoAdmissionMode::Automatic),
                    reason: None,
                    task_id: Some(task_id.into()),
                    refusal_code: None,
                    created_at: 100,
                    updated_at: 100,
                };
                st.delegation_store
                    .insert_auto_admission_receipt(&receipt)
                    .unwrap();
                st.delegation_store.insert(&task, req_id, b"c1").unwrap();
            };

        let original_epoch = st.coordinator_epoch;
        insert_interrupted_task(&st, "task-conv-prod", "req-conv-prod", original_epoch);
        insert_interrupted_task(&st, "task-conv-verif", "req-conv-verif", original_epoch);
        insert_interrupted_task(&st, "task-simple", "req-simple", original_epoch);

        let make_conv_step =
            |step_id: &str, phase: &str, ptid: Option<&str>, vtid: Option<&str>| {
                let mut step = NativeGraphStepRecord {
                    step_id: step_id.into(),
                    depends_on: Vec::new(),
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    pass_dependency_results: false,
                    delegation: sample_auto(step_id),
                    state: "running".into(),
                    task_id: ptid.map(str::to_string),
                    started_at: Some(100),
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                    result_excerpt: None,
                    factual_summary: None,
                    error: None,
                    error_detail: None,
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    base_from_step: None,
                    origin_base_commit: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    convergence: Some(GraphConvergenceLoop {
                        verify: sample_auto("review"),
                        max_iterations: 3,
                        stop_on_stagnation: true,
                        escalation: None,
                        gate: None,
                        different_provider: true,
                        pre_verify: None,
                    }),
                    convergence_state: Some(NativeGraphConvergenceState {
                        current_iteration: 1,
                        max_iterations: 3,
                        total_max_iterations: 3,
                        stop_on_stagnation: true,
                        phase: phase.into(),
                        escalation_tier: 0,
                        tier_escalated: false,
                        escalated_from_reason: None,
                        producer_task_id: ptid.map(str::to_string),
                        prior_producer_task_ids: Vec::new(),
                        producer_expected_round: 1,
                        verifier_task_id: vtid.map(str::to_string),
                        last_producer_commit: None,
                        last_blocking_fingerprint: None,
                        seen_commits: Vec::new(),
                        seen_blocking_fingerprints: Vec::new(),
                        gate_runs: 0,
                        gate_failures: 0,
                        gate_saved_verifier_calls: 0,
                        stagnation_saved_iterations: 0,
                        metrics_recorded: false,
                        outcome: None,
                        iterations: Vec::new(),
                        escalation_candidates: Vec::new(),
                        winning_candidate_id: None,
                        candidates_cancelled: 0,
                        verifier_retry_after: None,
                        verifier_start_retries: 0,
                        verifier_capacity_waits: 0,
                        verifier_exhausted_families: Vec::new(),
                        gate_retry_after: None,
                        pre_verify_completed_iteration: 0,
                        pre_verify_active: false,
                        gate_transient_retries: 0,
                    }),
                    map: None,
                    map_state: None,
                    metrics_recorded: false,
                };
                step.state = "running".into();
                step
            };

        let mut graph = NativeGraphRecord {
            graph_id: "graph-restart-test".into(),
            owner: "owner-revue".into(),
            owner_instance: "inst-owner".into(),
            request_id: "req-graph-restart".into(),
            title: None,
            roadmap_ref: None,
            bridget_build_id: "test-build".into(),
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            budget_usage: NativeGraphBudgetUsage::default(),
            state: "running".into(),
            topological_order: vec!["s_prod".into(), "s_verif".into(), "s_simple".into()],
            steps: vec![
                make_conv_step("s_prod", "producing", Some("task-conv-prod"), None),
                make_conv_step(
                    "s_verif",
                    "verifying",
                    Some("task-done"),
                    Some("task-conv-verif"),
                ),
                NativeGraphStepRecord {
                    step_id: "s_simple".into(),
                    depends_on: Vec::new(),
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    pass_dependency_results: false,
                    delegation: sample_auto("s_simple"),
                    state: "running".into(),
                    task_id: Some("task-simple".into()),
                    started_at: Some(100),
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                    result_excerpt: None,
                    factual_summary: None,
                    error: None,
                    error_detail: None,
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    base_from_step: None,
                    origin_base_commit: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    convergence: None,
                    convergence_state: None,
                    map: None,
                    map_state: None,
                    metrics_recorded: false,
                },
            ],
            blackboard: Default::default(),
            attested_permissions: None,
            parent_thread: None,
            communication_project: None,
            notice_sent: false,
            canonical: Vec::new(),
            on_complete_handoff: None,
            handoff_receipt: None,
            on_approve_land: None,
            land_receipt: None,
            created_at: 100,
            updated_at: 100,
        };

        // 1) Meme epoque coordinateur : la preparation est encore en cours, aucune fausse erreur.
        let (changed_same, cancels_same) = sync_steps_from_tasks(&st, &mut graph, 150);
        assert!(!changed_same);
        assert!(cancels_same.is_empty());
        assert_eq!(graph.steps[0].state, "running");

        // 2) Apres redemarrage du coordinateur (coordinator_epoch + 1) :
        //    - s_prod (producing) echoue explicitement avec coordinator_restarted_before_prepared + cancel
        //    - s_verif (verifying) reprogramme un retry propre (pending_verify) + cancel de l'ancienne tache
        //    - s_simple echoue explicitement avec coordinator_restarted_before_prepared + cancel
        st.coordinator_epoch += 1;
        let (changed, cancels) = sync_steps_from_tasks(&st, &mut graph, 200);
        assert!(changed);
        assert_eq!(graph.steps[0].state, "failed");
        assert_eq!(
            graph.steps[0].error.as_deref(),
            Some("coordinator_restarted_before_prepared")
        );
        assert_eq!(
            graph.steps[0].convergence_state.as_ref().unwrap().phase,
            "done"
        );
        assert_eq!(graph.steps[1].state, "running");
        let verif_cs = graph.steps[1].convergence_state.as_ref().unwrap();
        assert_eq!(verif_cs.phase, "pending_verify");
        assert_eq!(verif_cs.verifier_start_retries, 1);
        assert!(verif_cs.verifier_task_id.is_none());
        assert_eq!(graph.steps[2].state, "failed");
        assert_eq!(
            graph.steps[2].error.as_deref(),
            Some("coordinator_restarted_before_prepared")
        );
        assert!(cancels.contains(&"task-conv-prod".to_string()));
        assert!(cancels.contains(&"task-conv-verif".to_string()));
        assert!(cancels.contains(&"task-simple".to_string()));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn map_refusal_preserves_first_task_without_claiming_cancellation() {
        let id = uuid::Uuid::new_v4().to_string();
        let code = "remote_prepare:ResourceLimit";
        let mut result = json!({
            "status":"refused", "code":code, "message":"Préparation refusée.",
            "detail":{"admission":{"state":"admitted","task_id":id},"stage":"remote_prepare"}
        });
        let receipt = result["detail"].clone();
        describe_start_refusal(&mut result, &id);
        let text = format_admission_refusal_error(None, &result, code, "", 768);
        assert!(text.starts_with(code));
        assert!(text.chars().take(200).collect::<String>().contains(&id));
        assert!(text.contains("bridget_task_status") && text.contains("Préparation refusée"));
        assert!(!text.contains("annulée"));
        assert_eq!(result["detail"], receipt);
        assert_eq!(result["status"], "refused");
        assert!(result.get("task_id").is_none());
        let before = result.clone();
        describe_start_refusal(&mut result, "nom-privé");
        assert_eq!(result, before);
    }

    #[test]
    fn map_refusal_distinguishes_capacity_receipts_without_an_existing_task() {
        let code = "routing_candidate_unavailable";
        for (state, expected) in [("pending", "en attente"), ("not_recorded", "Aucun reçu")] {
            let mut result = json!({
                "status":"refused", "message":"Limite de sonde.",
                "detail":{"admission":{"state":state,"task_id":null},
                          "probe_targets":[{"code":"resource_limit","machine_id":"m1"}]}
            });
            let text = format_admission_refusal_error(None, &result, code, "", 768);
            assert!(text.contains(expected) && text.contains("m1:resource_limit"));
            assert!(!text.contains("bridget_task_status"));
            result["detail"]["probe_targets"][0]["code"] = json!("workspace_unavailable");
            assert_eq!(capacity_receipt_hint(&result, code), "");
        }
    }

    #[test]
    fn spec437_graph_handles_starting_stalled_on_remote_start_resource_limit() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-graph-start-stalled-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let config = DaemonConfig {
            db_path: dir.join("bridget.db"),
            socket_path: dir.join("bridget.sock"),
            ..DaemonConfig::default()
        };
        let (tx, _rx) = std::sync::mpsc::channel();
        let st = DaemonState::new(&config, tx).unwrap();

        let resp_inbound = DaemonToWrapper::NativeDelegationResult {
            result: serde_json::json!({
                "status": "starting",
                "task_id": "task-inbound",
                "error": "remote_start_failed:remote_start:ResourceLimit:cause=inbound_queue"
            }),
        };
        assert_eq!(
            recoverable_start_task(&resp_inbound),
            Some((
                "task-inbound",
                "remote_start_failed:remote_start:ResourceLimit:cause=inbound_queue"
            ))
        );
        assert!(is_orthogonal_fallback_refusal(
            "remote_start_failed:remote_start:ResourceLimit:cause=inbound_queue"
        ));
        assert!(is_orthogonal_fallback_refusal("start_recovery_exhausted"));

        let resp_uncertain = DaemonToWrapper::NativeDelegationResult {
            result: serde_json::json!({
                "status": "starting",
                "task_id": "task-uncertain",
                "error": "remote_start_failed:remote_release_unconfirmed"
            }),
        };
        assert_eq!(recoverable_start_task(&resp_uncertain), None);

        let insert_starting = |task_id: &str, req_id: &str, err: &str, relaunched: bool| {
            let mut task = crate::delegation::lineage_test_task(
                task_id,
                "owner-revue",
                "inst-owner",
                "inst-owner",
                &format!("child-{task_id}"),
                None,
                "starting",
                100,
            );
            task.mission_issued_at = None;
            task.error = Some(err.into());
            if relaunched {
                task.start_recovery = Some(crate::delegation::StartRecovery {
                    phase: crate::delegation::StartRecoveryPhase::Relaunched,
                    previous: bridget_transport::protocol::WorkerCommandIdentity {
                        task_id: task_id.into(),
                        command_id: format!("cmd-{task_id}"),
                        instance_id: format!("inst-{task_id}"),
                        generation: 1,
                    },
                    previous_issued_at: 100,
                    previous_deadline_at: 200,
                    new_command_id: format!("{task_id}-start-1"),
                    issued_at: 120,
                    history: Vec::new(),
                    local_refusals: Vec::new(),
                });
            }
            st.delegation_store.insert(&task, req_id, b"c1").unwrap();
        };

        let inbound_err = "remote_start_failed:remote_start:ResourceLimit:cause=inbound_queue";
        insert_starting("t-prod", "r-prod", inbound_err, false);
        insert_starting("t-verif", "r-verif", inbound_err, false);
        insert_starting("t-simple", "r-simple", inbound_err, false);
        insert_starting(
            "t-uncertain",
            "r-uncertain",
            "remote_start_failed:remote_release_unconfirmed",
            false,
        );
        insert_starting("t-relaunched", "r-relaunched", inbound_err, true);

        let make_conv_step =
            |step_id: &str, phase: &str, ptid: Option<&str>, vtid: Option<&str>| {
                NativeGraphStepRecord {
                    step_id: step_id.into(),
                    depends_on: Vec::new(),
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    pass_dependency_results: false,
                    delegation: sample_auto(step_id),
                    state: "running".into(),
                    task_id: ptid.map(str::to_string),
                    started_at: Some(100),
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                    result_excerpt: None,
                    factual_summary: None,
                    error: None,
                    error_detail: None,
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    base_from_step: None,
                    origin_base_commit: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    convergence: Some(GraphConvergenceLoop {
                        verify: sample_auto("review"),
                        max_iterations: 3,
                        stop_on_stagnation: true,
                        escalation: None,
                        gate: None,
                        different_provider: true,
                        pre_verify: None,
                    }),
                    convergence_state: Some(NativeGraphConvergenceState {
                        current_iteration: 2,
                        max_iterations: 3,
                        total_max_iterations: 3,
                        stop_on_stagnation: true,
                        phase: phase.into(),
                        escalation_tier: 0,
                        tier_escalated: false,
                        escalated_from_reason: None,
                        producer_task_id: ptid.map(str::to_string),
                        prior_producer_task_ids: Vec::new(),
                        producer_expected_round: 1,
                        verifier_task_id: vtid.map(str::to_string),
                        last_producer_commit: None,
                        last_blocking_fingerprint: None,
                        seen_commits: Vec::new(),
                        seen_blocking_fingerprints: Vec::new(),
                        gate_runs: 0,
                        gate_failures: 0,
                        gate_saved_verifier_calls: 0,
                        stagnation_saved_iterations: 0,
                        metrics_recorded: false,
                        outcome: None,
                        iterations: Vec::new(),
                        escalation_candidates: Vec::new(),
                        winning_candidate_id: None,
                        candidates_cancelled: 0,
                        verifier_retry_after: None,
                        verifier_start_retries: 0,
                        verifier_capacity_waits: 0,
                        verifier_exhausted_families: Vec::new(),
                        gate_retry_after: None,
                        pre_verify_completed_iteration: 0,
                        pre_verify_active: false,
                        gate_transient_retries: 0,
                    }),
                    map: None,
                    map_state: None,
                    metrics_recorded: false,
                }
            };
        let make_simple = |step_id: &str, tid: &str| NativeGraphStepRecord {
            step_id: step_id.into(),
            depends_on: Vec::new(),
            when: GraphStepCondition::AllSucceeded,
            when_outcomes: Vec::new(),
            pass_dependency_results: false,
            delegation: sample_auto(step_id),
            state: "running".into(),
            task_id: Some(tid.into()),
            started_at: Some(100),
            finished_at: None,
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
            result_excerpt: None,
            factual_summary: None,
            error: None,
            error_detail: None,
            model_tier: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            base_from_step: None,
            origin_base_commit: None,
            blackboard_reads: Vec::new(),
            blackboard_writes: Vec::new(),
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            convergence: None,
            convergence_state: None,
            map: None,
            map_state: None,
            metrics_recorded: false,
        };

        let mut graph = NativeGraphRecord {
            graph_id: "graph-stalled-start".into(),
            owner: "owner-revue".into(),
            owner_instance: "inst-owner".into(),
            request_id: "req-graph-stalled".into(),
            title: None,
            roadmap_ref: None,
            bridget_build_id: "test-build".into(),
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            budget_usage: NativeGraphBudgetUsage::default(),
            state: "running".into(),
            topological_order: vec![
                "s_prod".into(),
                "s_verif".into(),
                "s_simple".into(),
                "s_uncertain".into(),
                "s_relaunched".into(),
            ],
            steps: vec![
                make_conv_step("s_prod", "producing", Some("t-prod"), None),
                make_conv_step("s_verif", "verifying", Some("t-done"), Some("t-verif")),
                make_simple("s_simple", "t-simple"),
                make_simple("s_uncertain", "t-uncertain"),
                make_simple("s_relaunched", "t-relaunched"),
            ],
            blackboard: Default::default(),
            attested_permissions: None,
            parent_thread: None,
            communication_project: None,
            notice_sent: false,
            canonical: Vec::new(),
            on_complete_handoff: None,
            handoff_receipt: None,
            on_approve_land: None,
            land_receipt: None,
            created_at: 100,
            updated_at: 100,
        };

        let (changed, cancels) = sync_steps_from_tasks(&st, &mut graph, 200);
        assert!(changed);
        assert_eq!(graph.steps[0].state, "failed");
        assert_eq!(graph.steps[0].error.as_deref(), Some(inbound_err));
        assert_eq!(
            graph.steps[0].convergence_state.as_ref().unwrap().phase,
            "done"
        );
        assert_eq!(graph.steps[1].state, "running");
        let verif_cs = graph.steps[1].convergence_state.as_ref().unwrap();
        assert_eq!(verif_cs.phase, "pending_verify");
        assert_eq!(verif_cs.verifier_start_retries, 1);
        assert!(verif_cs.verifier_task_id.is_none());
        assert_eq!(graph.steps[2].state, "failed");
        assert_eq!(graph.steps[2].error.as_deref(), Some(inbound_err));
        // Refus incertain et reprise en vol : jamais annulés ni marqués en échec.
        assert_eq!(graph.steps[3].state, "running");
        assert_eq!(graph.steps[4].state, "running");
        assert!(cancels.contains(&"t-prod".to_string()));
        assert!(cancels.contains(&"t-verif".to_string()));
        assert!(cancels.contains(&"t-simple".to_string()));
        assert!(!cancels.contains(&"t-uncertain".to_string()));
        assert!(!cancels.contains(&"t-relaunched".to_string()));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec323_roadmap_ref_graph_view_and_presence_events() {
        let graph_ref = bridget_transport::protocol::RoadmapRef {
            project_id: "bridget".into(),
            item_id: "BR-C6-PONT-KAIRN".into(),
            url: Some("https://roadmap.cartae.app/?project=bridget#BR-C6-PONT-KAIRN".into()),
        };
        let step_ref = bridget_transport::protocol::RoadmapRef {
            project_id: "bridget".into(),
            item_id: "spec323-lot1b-presence-ephemere".into(),
            url: None,
        };
        let mut step1_del = sample_auto("lot1a");
        step1_del.roadmap_ref = Some(graph_ref.clone());
        let mut step2_del = sample_auto("lot1b");
        step2_del.roadmap_ref = Some(step_ref.clone());

        let mut graph = NativeGraphRecord {
            graph_id: "graph-spec323-presence".into(),
            owner: "owner-1".into(),
            owner_instance: "inst-1".into(),
            request_id: "req-spec323-presence".into(),
            title: Some("Pont Kairn".into()),
            roadmap_ref: Some(graph_ref.clone()),
            bridget_build_id: "test-build".into(),
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            budget_usage: NativeGraphBudgetUsage::default(),
            state: "running".into(),
            topological_order: vec!["s1".into(), "s2".into()],
            steps: vec![
                NativeGraphStepRecord {
                    step_id: "s1".into(),
                    depends_on: vec![],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: true,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: step1_del,
                    convergence: None,
                    convergence_state: Some(NativeGraphConvergenceState {
                        current_iteration: 2,
                        max_iterations: 3,
                        total_max_iterations: 4,
                        stop_on_stagnation: true,
                        phase: "verifying".into(),
                        escalation_tier: 0,
                        tier_escalated: false,
                        escalated_from_reason: None,
                        producer_task_id: Some("t-prod".into()),
                        prior_producer_task_ids: Vec::new(),
                        producer_expected_round: 2,
                        verifier_task_id: Some("t-verif".into()),
                        last_producer_commit: None,
                        last_blocking_fingerprint: None,
                        seen_commits: Vec::new(),
                        seen_blocking_fingerprints: Vec::new(),
                        gate_runs: 0,
                        gate_failures: 0,
                        gate_saved_verifier_calls: 0,
                        stagnation_saved_iterations: 0,
                        metrics_recorded: false,
                        outcome: None,
                        iterations: Vec::new(),
                        escalation_candidates: Vec::new(),
                        winning_candidate_id: None,
                        candidates_cancelled: 0,
                        verifier_retry_after: None,
                        verifier_start_retries: 0,
                        verifier_capacity_waits: 0,
                        verifier_exhausted_families: Vec::new(),
                        gate_retry_after: None,
                        pre_verify_completed_iteration: 0,
                        pre_verify_active: false,
                        gate_transient_retries: 0,
                    }),
                    map: None,
                    map_state: None,
                    state: "running".into(),
                    task_id: Some("t-prod".into()),
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: Some(100),
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
                NativeGraphStepRecord {
                    step_id: "s2".into(),
                    depends_on: vec![],
                    base_from_step: None,
                    origin_base_commit: None,
                    pass_dependency_results: true,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    model_tier: None,
                    owned_paths: Vec::new(),
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    joined_commit: None,
                    joined_placement: None,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    blackboard_reads_injected: 0,
                    blackboard_writes_applied: 0,
                    metrics_recorded: false,
                    delegation: step2_del,
                    convergence: None,
                    convergence_state: None,
                    map: None,
                    map_state: None,
                    state: "running".into(),
                    task_id: Some("t-s2".into()),
                    error: None,
                    error_detail: None,
                    result_excerpt: None,
                    factual_summary: None,
                    started_at: Some(105),
                    finished_at: None,
                    start_capacity_waits: 0,
                    start_worker_waits: 0,
                    start_not_before: None,
                },
            ],
            blackboard: Default::default(),
            attested_permissions: None,
            parent_thread: None,
            communication_project: None,
            notice_sent: false,
            canonical: Vec::new(),
            on_complete_handoff: None,
            handoff_receipt: None,
            on_approve_land: None,
            land_receipt: None,
            created_at: 100,
            updated_at: 110,
        };

        let view = graph_view(&graph);
        assert_eq!(view["roadmap_ref"]["project_id"], "bridget");
        assert_eq!(view["roadmap_ref"]["item_id"], "BR-C6-PONT-KAIRN");

        let events = build_graph_presence_events(&graph, 120);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].item_id, "BR-C6-PONT-KAIRN");
        assert_eq!(events[0].state, "converging");
        assert_eq!(events[0].phase.as_deref(), Some("verifying"));
        assert_eq!(events[0].iteration, Some(2));
        assert_eq!(events[0].max_iterations, Some(4));
        assert_eq!(events[1].item_id, "spec323-lot1b-presence-ephemere");
        assert_eq!(events[1].state, "running");

        // Contrat kairn-bridge-v1.1 : mini-graphe compact inclus (0 prompt).
        let g = events[0]
            .graph
            .as_ref()
            .expect("champ optionnel graph attendu pour un graphe Bridget");
        assert_eq!(g.title, "Pont Kairn");
        assert_eq!(g.status, "running");
        assert_eq!(g.steps.len(), 2);
        assert_eq!(g.steps[0].step_id, "s1");
        assert_eq!(g.steps[0].status, "converging");
        assert_eq!(g.steps[0].phase.as_deref(), Some("verifying"));
        assert_eq!(g.steps[0].iteration, Some(2));
        assert_eq!(g.steps[0].max_iterations, Some(4));
        assert_eq!(g.steps[1].step_id, "s2");
        assert_eq!(g.steps[1].status, "running");

        // Cloture du graphe -> etat "finished" pour toutes les references.
        graph.state = "completed".into();
        let finished_events = build_graph_presence_events(&graph, 200);
        assert_eq!(finished_events.len(), 2);
        assert!(finished_events.iter().all(|e| e.state == "finished"));
        assert_eq!(
            finished_events[0].graph.as_ref().map(|g| g.status.as_str()),
            Some("completed")
        );
    }

    #[test]
    fn inc_20261206_effective_family_distinguishes_glm_under_claude_engine() {
        assert_eq!(
            super::native_delegation::effective_engine_family(Some("claude"), Some("glm-5.4")),
            "glm"
        );
        assert_eq!(
            super::native_delegation::effective_engine_family(
                Some("claude"),
                Some("claude-opus-5-5")
            ),
            "claude"
        );
        assert_eq!(
            super::native_delegation::effective_engine_family(
                Some("antigravity"),
                Some("gemini-4-neon-high")
            ),
            "antigravity"
        );
        assert_eq!(
            super::native_delegation::effective_engine_family(Some("codex"), Some("gpt-6.2-sol")),
            "codex"
        );
        assert!(is_quota_exhausted_verifier_failure(Some("usage_limit")));
        assert!(is_quota_exhausted_verifier_failure(Some(
            r#"{"code":"usage_limit","limit_reset_at":1796887603}"#
        )));
        assert!(is_quota_exhausted_verifier_failure(Some(
            "provider_quota_exhausted"
        )));
        assert!(!is_quota_exhausted_verifier_failure(Some(
            "remote_start_failed"
        )));
    }

    #[test]
    fn inc_20261206_verifier_usage_limit_triggers_failover_without_losing_commit() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-inc20261206-failover-{}-{}",
            std::process::id(),
            unix_timestamp()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let config = DaemonConfig {
            db_path: dir.join("bridget.db"),
            socket_path: dir.join("bridget.sock"),
            ..DaemonConfig::default()
        };
        let (tx, _rx) = std::sync::mpsc::channel();
        let mut st = DaemonState::new(&config, tx).unwrap();
        let now = unix_timestamp();
        // Deux familles orthogonales disponibles sur la machine : codex (qui vient d'echouer) et antigravity (sain).
        let mut catalogues = std::collections::HashMap::new();
        for eng in ["claude", "codex", "antigravity"] {
            catalogues.insert(
                eng.to_string(),
                super::native_provider_catalogue::CachedCatalogue {
                    sequence: 1,
                    received: std::time::Instant::now(),
                    received_at: now,
                    value: bridget_transport::provider_catalogue::ProviderCatalogue {
                        connection_id: format!("{eng}-mon"),
                        definition_digest: "d".into(),
                        observed_at: now,
                        state: bridget_transport::provider_catalogue::CatalogueState::Observed,
                        account_scope: None,
                        models: Vec::new(),
                        cause: None,
                    },
                },
            );
        }
        st.remote_workers.insert(
            "monordinateur".into(),
            super::RemoteWorkerConnection {
                identity: bridget_transport::protocol::WorkerIdentity {
                    worker_id: "worker-monordinateur".into(),
                    machine_id: "monordinateur".into(),
                    provisioning_revision: 1,
                },
                conn_id: "conn-mon".into(),
                epoch: "epoch-test".into(),
                capabilities: Vec::new(),
                catalogues,
                catalogue_refresh_id: "epoch-test".into(),
                catalogue_refresh_at: None,
                contact: bridget_transport::protocol::WorkerContactState::Connected,
                last_contact: std::time::Instant::now(),
                last_contact_at: now,
            },
        );
        // Enregistrer la tache producteur (claude) et la tache verificateur echouee sur usage_limit (codex).
        let mut prod = crate::delegation::lineage_test_task(
            "t-prod-63e3",
            "owner-parix",
            "inst-owner",
            "inst-owner",
            "child-prod-63e3",
            None,
            "result_available",
            now - 120,
        );
        prod.definition.command = "claude".into();
        st.delegation_store
            .insert(&prod, "req-prod-63e3", b"c1")
            .unwrap();

        let mut verif = crate::delegation::lineage_test_task(
            "t-verif-1c66",
            "owner-parix",
            "inst-owner",
            "inst-owner",
            "child-verif-1c66",
            None,
            "failed",
            now - 10,
        );
        verif.definition.command = "codex".into();
        verif.error = Some(r#"{"code":"usage_limit","limit_reset_at":1796887603}"#.into());
        st.delegation_store
            .insert(&verif, "req-verif-1c66", b"c2")
            .unwrap();

        let mut verify_del = sample_auto("verify");
        verify_del.machine_id = Some("monordinateur".into());
        let mut step = NativeGraphStepRecord {
            step_id: "poteau_du_feu".into(),
            depends_on: Vec::new(),
            when: GraphStepCondition::AllSucceeded,
            when_outcomes: Vec::new(),
            pass_dependency_results: false,
            model_tier: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            base_from_step: None,
            origin_base_commit: None,
            blackboard_reads: Vec::new(),
            blackboard_writes: Vec::new(),
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            delegation: sample_auto("produce"),
            state: "running".into(),
            task_id: Some("t-verif-1c66".into()),
            error: None,
            error_detail: None,
            result_excerpt: None,
            factual_summary: None,
            started_at: Some(now - 60),
            finished_at: None,
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
            convergence: Some(GraphConvergenceLoop {
                verify: verify_del,
                max_iterations: 3,
                stop_on_stagnation: true,
                escalation: None,
                gate: None,
                different_provider: true,
                pre_verify: None,
            }),
            convergence_state: Some(NativeGraphConvergenceState {
                current_iteration: 1,
                max_iterations: 3,
                total_max_iterations: 3,
                stop_on_stagnation: true,
                phase: "verifying".into(),
                escalation_tier: 0,
                tier_escalated: false,
                escalated_from_reason: None,
                producer_task_id: Some("t-prod-63e3".into()),
                prior_producer_task_ids: Vec::new(),
                producer_expected_round: 1,
                verifier_task_id: Some("t-verif-1c66".into()),
                last_producer_commit: Some("961203d681cddad8a3ec84bf0a72f939e1ee672c".into()),
                last_blocking_fingerprint: None,
                seen_commits: Vec::new(),
                seen_blocking_fingerprints: Vec::new(),
                gate_runs: 1,
                gate_failures: 0,
                gate_saved_verifier_calls: 0,
                stagnation_saved_iterations: 0,
                metrics_recorded: false,
                outcome: None,
                iterations: Vec::new(),
                escalation_candidates: Vec::new(),
                winning_candidate_id: None,
                candidates_cancelled: 0,
                verifier_start_retries: 0,
                verifier_capacity_waits: 0,
                verifier_retry_after: None,
                verifier_exhausted_families: Vec::new(),
                gate_transient_retries: 0,
                gate_retry_after: None,
                pre_verify_completed_iteration: 0,
                pre_verify_active: false,
            }),
            map: None,
            map_state: None,
            metrics_recorded: false,
        };

        let (changed, _) = sync_convergence_step_from_tasks(&st, &mut step, now);
        assert!(changed);
        // Le commit du producteur est preserve et l'etape repasse en pending_verify avec codex exclu.
        assert_eq!(step.state, "running");
        let cs = step.convergence_state.as_ref().unwrap();
        assert_eq!(cs.phase, "pending_verify");
        assert_eq!(cs.verifier_task_id, None);
        assert_eq!(cs.verifier_start_retries, 1);
        assert_eq!(cs.verifier_exhausted_families, vec!["codex".to_string()]);
        assert_eq!(
            cs.last_producer_commit.as_deref(),
            Some("961203d681cddad8a3ec84bf0a72f939e1ee672c")
        );
        // La selection suivante exclut claude (producteur) et codex (epuise) -> choisit antigravity.
        // Cursor est un moteur integre du registre par defaut (a3fa9447) : on l'exclut aussi pour que
        // seul antigravity reste candidat, sans dependre de l'ordre alphabetique du departage.
        let pick = super::native_delegation::pick_diverse_healthy_engine_pick_for_machine_pub(
            &st,
            &["claude", "codex", "cursor"],
            Some("monordinateur"),
        )
        .expect("antigravity disponible");
        assert_eq!(pick.family, "antigravity");
        assert_eq!(pick.engine, "antigravity");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn incident620_workspace_trust_is_not_transient_or_a_verdict() {
        let code = "remote_start_failed:workspace_trust_required:exit=78";
        assert!(is_deterministic_verifier_engine_failure(Some(code)));
        assert!(!is_transient_verifier_start_failure(Some(code)));
        assert!(!is_quota_exhausted_verifier_failure(Some(code)));
        let label = format!("trust-{}", &uuid::Uuid::new_v4().to_string()[..8]);
        let (st, config) = super::super::presence_tests::state_with_registered_agent(&label);
        let now = unix_timestamp();
        let mut task = crate::delegation::lineage_test_task(
            "ver-1",
            "owner",
            "inst",
            "inst",
            "child",
            None,
            "failed",
            now - 10,
        );
        task.definition.command = "cursor-agent".into();
        task.error = Some(code.into());
        st.delegation_store
            .insert(&task, "req-620", b"v620")
            .unwrap();
        let mut step = review_step(3, true);
        let verify = &mut step.convergence.as_mut().unwrap().verify;
        verify.engine = None;
        assert!(verifier_choice_is_free(verify));
        let mut alternative = verify.clone();
        let other = select_verifier_after_trust_refusal(&st, &mut alternative, &["cursor"])
            .expect("autre famille disponible");
        assert_ne!(other, "cursor");
        let all = ["cursor", "claude", "codex", "antigravity", "glm"];
        assert!(select_verifier_after_trust_refusal(&st, &mut verify.clone(), &all).is_none());
        let mut limited = verify.clone();
        limited.tier = Some(bridget_transport::protocol::CapabilityClass::A);
        assert!(select_verifier_after_trust_refusal(&st, &mut limited, &all).is_none());
        verify.connection_id = Some("cursor-test".into());
        assert!(!verifier_choice_is_free(verify));
        let mut automatic = step.clone();
        automatic.convergence.as_mut().unwrap().verify.connection_id = None;
        let (changed, cancellations) = sync_convergence_step_from_tasks(&st, &mut automatic, now);
        assert!(changed && cancellations.is_empty());
        let next = automatic.convergence_state.unwrap();
        assert_eq!(next.phase, "pending_verify");
        assert_eq!(next.verifier_exhausted_families, vec!["cursor"]);
        assert_eq!(next.last_producer_commit, Some("a".repeat(40)));
        let (changed, cancellations) = sync_convergence_step_from_tasks(&st, &mut step, now);
        assert!(changed && cancellations.is_empty());
        assert_eq!(step.state, "failed");
        assert_eq!(step.error.as_deref(), Some(code));
        let state = step.convergence_state.as_ref().unwrap();
        assert_eq!(state.verifier_start_retries, 0);
        assert_eq!(state.last_producer_commit, Some("a".repeat(40)));
        assert_eq!(
            projected_graph_step_detail(&step).unwrap()["code"],
            "workspace_trust_required"
        );
        drop(st);
        let _ = std::fs::remove_file(&config.db_path);
    }

    #[test]
    fn spec452_deterministic_verifier_model_failure_is_not_transient_and_respects_pinning() {
        assert!(is_deterministic_verifier_engine_failure(Some(
            "remote_start_failed:model_not_accepted:exit=1"
        )));
        assert!(is_deterministic_verifier_engine_failure(Some(
            "remote_start_failed:command_missing:exit=1"
        )));
        assert!(!is_transient_verifier_start_failure(Some(
            "remote_start_failed:model_not_accepted:exit=1"
        )));
        assert!(is_transient_verifier_start_failure(Some(
            "remote_start_failed:negotiation_failed:exit=1"
        )));
    }

    #[test]
    fn spec455_verifier_acp_permission_denied_fails_over_or_retries_once_without_dropping_commit() {
        assert!(is_recoverable_verifier_adapter_failure(Some(
            "acp_permission_denied : réponse vide après refus de permission ACP (File ../db1ae3/main.rs)"
        )));
        assert!(is_recoverable_verifier_adapter_failure(Some(
            "acp_empty_response : réponse vide (stop_reason=cancelled)"
        )));
        assert!(!is_recoverable_verifier_adapter_failure(Some(
            "usage_limit"
        )));
        assert!(is_recoverable_verifier_adapter_failure(Some(
            "livraison échouée: acp_provider_exited : le programme du fournisseur a fermé sa sortie"
        )));

        let dir = std::env::temp_dir().join(format!(
            "bridget-spec455-acp-failover-{}-{}",
            std::process::id(),
            unix_timestamp()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let config = DaemonConfig {
            db_path: dir.join("bridget.db"),
            socket_path: dir.join("bridget.sock"),
            ..DaemonConfig::default()
        };
        let (tx, _rx) = std::sync::mpsc::channel();
        let mut st = DaemonState::new(&config, tx).unwrap();
        let now = unix_timestamp();
        let mut catalogues = std::collections::HashMap::new();
        for eng in ["claude", "codex", "antigravity"] {
            catalogues.insert(
                eng.to_string(),
                super::native_provider_catalogue::CachedCatalogue {
                    sequence: 1,
                    received: std::time::Instant::now(),
                    received_at: now,
                    value: bridget_transport::provider_catalogue::ProviderCatalogue {
                        connection_id: format!("{eng}-mon"),
                        definition_digest: "d".into(),
                        observed_at: now,
                        state: bridget_transport::provider_catalogue::CatalogueState::Observed,
                        account_scope: None,
                        models: Vec::new(),
                        cause: None,
                    },
                },
            );
        }
        st.remote_workers.insert(
            "monordinateur".into(),
            super::RemoteWorkerConnection {
                identity: bridget_transport::protocol::WorkerIdentity {
                    worker_id: "worker-monordinateur".into(),
                    machine_id: "monordinateur".into(),
                    provisioning_revision: 1,
                },
                conn_id: "conn-mon".into(),
                epoch: "epoch-test".into(),
                capabilities: Vec::new(),
                catalogues,
                catalogue_refresh_id: "epoch-test".into(),
                catalogue_refresh_at: None,
                contact: bridget_transport::protocol::WorkerContactState::Connected,
                last_contact: std::time::Instant::now(),
                last_contact_at: now,
            },
        );

        let mut prod = crate::delegation::lineage_test_task(
            "t-prod-455",
            "owner-parix",
            "inst-owner",
            "inst-owner",
            "child-prod-455",
            None,
            "result_available",
            now - 120,
        );
        prod.definition.command = "claude".into();
        st.delegation_store
            .insert(&prod, "req-prod-455", b"c1")
            .unwrap();

        let mut verif = crate::delegation::lineage_test_task(
            "t-verif-455",
            "owner-parix",
            "inst-owner",
            "inst-owner",
            "child-verif-455",
            None,
            "failed",
            now - 10,
        );
        verif.definition.command = "agy".into();
        verif.error = Some(
            "acp_permission_denied : réponse vide après refus de permission ACP (File ../db1ae3/main.rs)"
                .into(),
        );
        st.delegation_store
            .insert(&verif, "req-verif-455", b"c2")
            .unwrap();

        // Cas 1 : verificateur orthogonal auto-choisi -> bascule vers codex en preservant le commit.
        let mut verify_del = sample_auto("verify");
        verify_del.engine = None;
        verify_del.machine_id = Some("monordinateur".into());
        let mut step = NativeGraphStepRecord {
            step_id: "monuments-uv".into(),
            depends_on: Vec::new(),
            when: GraphStepCondition::AllSucceeded,
            when_outcomes: Vec::new(),
            pass_dependency_results: false,
            model_tier: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            base_from_step: None,
            origin_base_commit: None,
            blackboard_reads: Vec::new(),
            blackboard_writes: Vec::new(),
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            delegation: sample_auto("produce"),
            state: "running".into(),
            task_id: Some("t-verif-455".into()),
            error: None,
            error_detail: None,
            result_excerpt: None,
            factual_summary: None,
            started_at: Some(now - 200),
            finished_at: None,
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
            convergence: Some(GraphConvergenceLoop {
                max_iterations: 3,
                verify: verify_del,
                different_provider: true,
                stop_on_stagnation: true,
                gate: None,
                escalation: None,
                pre_verify: None,
            }),
            convergence_state: Some(NativeGraphConvergenceState {
                current_iteration: 2,
                max_iterations: 3,
                total_max_iterations: 3,
                stop_on_stagnation: true,
                phase: "verifying".into(),
                escalation_tier: 0,
                tier_escalated: false,
                escalated_from_reason: None,
                producer_task_id: Some("t-prod-455".into()),
                prior_producer_task_ids: Vec::new(),
                producer_expected_round: 2,
                verifier_task_id: Some("t-verif-455".into()),
                last_producer_commit: Some("77354b7f40eb01d704c70c748dbc550b03fb1ef0".into()),
                last_blocking_fingerprint: None,
                seen_commits: Vec::new(),
                seen_blocking_fingerprints: Vec::new(),
                gate_runs: 2,
                gate_failures: 0,
                gate_saved_verifier_calls: 0,
                stagnation_saved_iterations: 0,
                metrics_recorded: false,
                outcome: None,
                iterations: Vec::new(),
                escalation_candidates: Vec::new(),
                winning_candidate_id: None,
                candidates_cancelled: 0,
                verifier_start_retries: 0,
                verifier_capacity_waits: 0,
                verifier_retry_after: None,
                verifier_exhausted_families: Vec::new(),
                gate_transient_retries: 0,
                gate_retry_after: None,
                pre_verify_completed_iteration: 0,
                pre_verify_active: false,
            }),
            map: None,
            map_state: None,
            metrics_recorded: false,
        };

        let (changed, _) = sync_convergence_step_from_tasks(&st, &mut step, now);
        assert!(changed);
        assert_eq!(step.state, "running");
        let cs = step.convergence_state.as_ref().unwrap();
        assert_eq!(cs.phase, "pending_verify");
        assert_eq!(cs.verifier_start_retries, 1);
        assert_eq!(
            cs.verifier_exhausted_families,
            vec!["antigravity".to_string()]
        );
        assert_eq!(
            cs.last_producer_commit.as_deref(),
            Some("77354b7f40eb01d704c70c748dbc550b03fb1ef0")
        );

        // Cas 2 : verificateur fige -> une seule reprise autorisee, puis echec reel au 2e refus.
        step.convergence.as_mut().unwrap().verify.engine = Some("antigravity".into());
        {
            let cs_mut = step.convergence_state.as_mut().unwrap();
            cs_mut.phase = "verifying".into();
            cs_mut.verifier_task_id = Some("t-verif-455".into());
            cs_mut.verifier_start_retries = 0;
            cs_mut.verifier_exhausted_families.clear();
        }
        let (changed, _) = sync_convergence_step_from_tasks(&st, &mut step, now);
        assert!(changed);
        assert_eq!(step.state, "running");
        assert_eq!(
            step.convergence_state.as_ref().unwrap().phase,
            "pending_verify"
        );
        assert_eq!(
            step.convergence_state
                .as_ref()
                .unwrap()
                .verifier_start_retries,
            1
        );

        {
            let cs_mut = step.convergence_state.as_mut().unwrap();
            cs_mut.phase = "verifying".into();
            cs_mut.verifier_task_id = Some("t-verif-455".into());
        }
        let (changed, _) = sync_convergence_step_from_tasks(&st, &mut step, now);
        assert!(changed);
        assert_eq!(step.state, "failed");
        assert!(
            step.error
                .as_deref()
                .unwrap_or("")
                .starts_with("acp_permission_denied")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec486_unparseable_verdict_relaunches_verifier_on_other_family_then_fails() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-spec486-unparseable-{}-{}",
            std::process::id(),
            unix_timestamp()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let config = DaemonConfig {
            db_path: dir.join("bridget.db"),
            socket_path: dir.join("bridget.sock"),
            ..DaemonConfig::default()
        };
        let (tx, _rx) = std::sync::mpsc::channel();
        let mut st = DaemonState::new(&config, tx).unwrap();
        let now = unix_timestamp();
        let mut catalogues = std::collections::HashMap::new();
        for eng in ["claude", "codex", "antigravity"] {
            catalogues.insert(
                eng.to_string(),
                super::native_provider_catalogue::CachedCatalogue {
                    sequence: 1,
                    received: std::time::Instant::now(),
                    received_at: now,
                    value: bridget_transport::provider_catalogue::ProviderCatalogue {
                        connection_id: format!("{eng}-mon"),
                        definition_digest: "d".into(),
                        observed_at: now,
                        state: bridget_transport::provider_catalogue::CatalogueState::Observed,
                        account_scope: None,
                        models: Vec::new(),
                        cause: None,
                    },
                },
            );
        }
        st.remote_workers.insert(
            "monordinateur".into(),
            super::RemoteWorkerConnection {
                identity: bridget_transport::protocol::WorkerIdentity {
                    worker_id: "worker-monordinateur".into(),
                    machine_id: "monordinateur".into(),
                    provisioning_revision: 1,
                },
                conn_id: "conn-mon".into(),
                epoch: "epoch-test".into(),
                capabilities: Vec::new(),
                catalogues,
                catalogue_refresh_id: "epoch-test".into(),
                catalogue_refresh_at: None,
                contact: bridget_transport::protocol::WorkerContactState::Connected,
                last_contact: std::time::Instant::now(),
                last_contact_at: now,
            },
        );

        let mut prod = crate::delegation::lineage_test_task(
            "t-prod-455",
            "owner-parix",
            "inst-owner",
            "inst-owner",
            "child-prod-455",
            None,
            "result_available",
            now - 120,
        );
        prod.definition.command = "claude".into();
        st.delegation_store
            .insert(&prod, "req-prod-455", b"c1")
            .unwrap();

        let mut verif = crate::delegation::lineage_test_task(
            "t-verif-455",
            "owner-parix",
            "inst-owner",
            "inst-owner",
            "child-verif-455",
            None,
            "result_available",
            now - 10,
        );
        verif.definition.command = "cursor-agent".into();
        verif.result = Some(
            "Vérification terminée : je formalise le verdict à partir des preuves lues.".into(),
        );
        st.delegation_store
            .insert(&verif, "req-verif-455", b"c2")
            .unwrap();

        // Cas 1 : verificateur orthogonal auto-choisi -> bascule vers codex en preservant le commit.
        let mut verify_del = sample_auto("verify");
        verify_del.engine = None;
        verify_del.machine_id = Some("monordinateur".into());
        let mut step = NativeGraphStepRecord {
            step_id: "monuments-uv".into(),
            depends_on: Vec::new(),
            when: GraphStepCondition::AllSucceeded,
            when_outcomes: Vec::new(),
            pass_dependency_results: false,
            model_tier: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            base_from_step: None,
            origin_base_commit: None,
            blackboard_reads: Vec::new(),
            blackboard_writes: Vec::new(),
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            delegation: sample_auto("produce"),
            state: "running".into(),
            task_id: Some("t-verif-455".into()),
            error: None,
            error_detail: None,
            result_excerpt: None,
            factual_summary: None,
            started_at: Some(now - 200),
            finished_at: None,
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
            convergence: Some(GraphConvergenceLoop {
                max_iterations: 3,
                verify: verify_del,
                different_provider: true,
                stop_on_stagnation: true,
                gate: None,
                escalation: None,
                pre_verify: None,
            }),
            convergence_state: Some(NativeGraphConvergenceState {
                current_iteration: 2,
                max_iterations: 3,
                total_max_iterations: 3,
                stop_on_stagnation: true,
                phase: "verifying".into(),
                escalation_tier: 0,
                tier_escalated: false,
                escalated_from_reason: None,
                producer_task_id: Some("t-prod-455".into()),
                prior_producer_task_ids: Vec::new(),
                producer_expected_round: 2,
                verifier_task_id: Some("t-verif-455".into()),
                last_producer_commit: Some("77354b7f40eb01d704c70c748dbc550b03fb1ef0".into()),
                last_blocking_fingerprint: None,
                seen_commits: Vec::new(),
                seen_blocking_fingerprints: Vec::new(),
                gate_runs: 2,
                gate_failures: 0,
                gate_saved_verifier_calls: 0,
                stagnation_saved_iterations: 0,
                metrics_recorded: false,
                outcome: None,
                iterations: Vec::new(),
                escalation_candidates: Vec::new(),
                winning_candidate_id: None,
                candidates_cancelled: 0,
                verifier_start_retries: 0,
                verifier_capacity_waits: 0,
                verifier_retry_after: None,
                verifier_exhausted_families: Vec::new(),
                gate_transient_retries: 0,
                gate_retry_after: None,
                pre_verify_completed_iteration: 0,
                pre_verify_active: false,
            }),
            map: None,
            map_state: None,
            metrics_recorded: false,
        };

        let (changed, _) = sync_convergence_step_from_tasks(&st, &mut step, now);
        assert!(changed);
        assert_eq!(
            step.state, "running",
            "un verdict illisible ne fait pas échouer l'étape"
        );
        let cs = step.convergence_state.as_ref().unwrap();
        assert_eq!(cs.phase, "pending_verify");
        assert_eq!(cs.verifier_start_retries, 1);
        assert!(cs.verifier_task_id.is_none());
        assert_eq!(
            cs.verifier_exhausted_families.len(),
            1,
            "famille du vérificateur muet écartée"
        );
        assert_eq!(
            cs.last_producer_commit.as_deref(),
            Some("77354b7f40eb01d704c70c748dbc550b03fb1ef0")
        );
        {
            let expected_retries = 2u8;
            let cs_mut = step.convergence_state.as_mut().unwrap();
            cs_mut.phase = "verifying".into();
            cs_mut.verifier_task_id = Some("t-verif-455".into());
            let (changed, _) = sync_convergence_step_from_tasks(&st, &mut step, now);
            assert!(changed);
            assert_eq!(step.state, "running");
            assert_eq!(
                step.convergence_state
                    .as_ref()
                    .unwrap()
                    .verifier_start_retries,
                expected_retries
            );
        }
        {
            let cs_mut = step.convergence_state.as_mut().unwrap();
            cs_mut.phase = "verifying".into();
            cs_mut.verifier_task_id = Some("t-verif-455".into());
        }
        let (changed, _) = sync_convergence_step_from_tasks(&st, &mut step, now);
        assert!(changed);
        assert_eq!(step.state, "failed");
        assert!(
            step.error
                .as_deref()
                .unwrap_or("")
                .starts_with("convergence_verdict_unparseable")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec326_graph_admission_rejects_parallel_owned_paths_overlap_and_accepts_git_join() {
        let mk_del = |id: &str| {
            let mut d = sample_auto("implement module");
            d.request_id = id.into();
            d.tier = Some(bridget_transport::protocol::CapabilityClass::A);
            d.posture = Some(SpawnPosture::Development);
            d.expected_base_commit = Some("a531c01fbc86be18d793bd70bea0ad462c443b97".into());
            d.workspace = Some(WorkspaceRequest::Worktree {
                base_ref: None,
                branch: None,
            });
            d
        };

        // 1. Deux etapes paralleles avec owned_paths en chevauchement -> refus a 0 jeton.
        let req_overlap = DelegateGraphRequest {
            request_id: "g-overlap-326".into(),
            title: None,
            on_failure: GraphFailurePolicy::CancelGraph,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            on_complete_handoff: None,
            on_approve_land: None,
            roadmap_ref: None,
            steps: vec![
                bridget_transport::protocol::DelegateGraphStep {
                    step_id: "branch_a".into(),
                    depends_on: Vec::new(),
                    base_from_step: None,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    pass_dependency_results: true,
                    model_tier: None,
                    tier: Some(bridget_transport::protocol::CapabilityClass::B),
                    pin: None,
                    owned_paths: vec!["src/shared/*".into()],
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    delegation: mk_del("s1"),
                    convergence: None,
                    map: None,
                    roadmap_ref: None,
                },
                bridget_transport::protocol::DelegateGraphStep {
                    step_id: "branch_b".into(),
                    depends_on: Vec::new(),
                    base_from_step: None,
                    when: GraphStepCondition::AllSucceeded,
                    when_outcomes: Vec::new(),
                    pass_dependency_results: true,
                    model_tier: None,
                    tier: Some(bridget_transport::protocol::CapabilityClass::B),
                    pin: None,
                    owned_paths: vec!["src/shared/*".into()],
                    merge_from_steps: Vec::new(),
                    git_join_only: false,
                    blackboard_reads: Vec::new(),
                    blackboard_writes: Vec::new(),
                    delegation: mk_del("s2"),
                    convergence: None,
                    map: None,
                    roadmap_ref: None,
                },
            ],
        };
        let (code, _) = validate_and_order_graph(&req_overlap).unwrap_err();
        assert_eq!(code, "graph_owned_paths_overlap");

        // 2. Deux etapes paralleles disjointes + etape git_join_only -> admission OK !
        let mut req_ok = req_overlap;
        req_ok.steps[0].owned_paths = vec!["src/mod_a/*".into()];
        req_ok.steps[1].owned_paths = vec!["src/mod_b/*".into()];
        req_ok
            .steps
            .push(bridget_transport::protocol::DelegateGraphStep {
                step_id: "join_ab".into(),
                depends_on: vec!["branch_a".into(), "branch_b".into()],
                base_from_step: None,
                when: GraphStepCondition::AllSucceeded,
                when_outcomes: Vec::new(),
                pass_dependency_results: false,
                model_tier: None,
                tier: None,
                pin: None,
                owned_paths: Vec::new(),
                merge_from_steps: vec!["branch_a".into(), "branch_b".into()],
                git_join_only: true,
                blackboard_reads: Vec::new(),
                blackboard_writes: Vec::new(),
                delegation: mk_del("s3"),
                convergence: None,
                map: None,
                roadmap_ref: None,
            });
        let order = validate_and_order_graph(&req_ok).unwrap();
        assert_eq!(order.last().map(String::as_str), Some("join_ab"));
    }

    #[test]
    fn incident458_resolve_capability_class_filters_by_machine_and_excluded_family() {
        let label = format!("inc458-cls-{}", &uuid::Uuid::new_v4().to_string()[..8]);
        let (mut st, _config) = super::super::presence_tests::state_with_registered_agent(&label);
        st.host = "cartae".into();
        let now = unix_timestamp();

        let mk_cat =
            |conn: &str, models: &[&str]| super::native_provider_catalogue::CachedCatalogue {
                sequence: 1,
                received: std::time::Instant::now(),
                received_at: now,
                value: bridget_transport::provider_catalogue::ProviderCatalogue {
                    connection_id: conn.into(),
                    definition_digest: "d".into(),
                    observed_at: now,
                    state: bridget_transport::provider_catalogue::CatalogueState::Observed,
                    account_scope: None,
                    models: models
                        .iter()
                        .map(|m| bridget_transport::provider_catalogue::CatalogueModel {
                            service_tiers_unavailable: false,
                            model: (*m).into(),
                            supported_efforts: Vec::new(),
                            default_effort: None,
                            service_tiers: Vec::new(),
                            default_service_tier: None,
                        })
                        .collect(),
                    cause: None,
                },
            };

        // Sur monordinateur : uniquement des modeles Classe S (claude-opus-5-5 et gemini-4-carbon-high), aucun Classe B.
        let mut mon_cats = std::collections::HashMap::new();
        mon_cats.insert("claude".into(), mk_cat("claude-mon", &["claude-opus-5-5"]));
        mon_cats.insert(
            "antigravity".into(),
            mk_cat("agy-mon", &["gemini-4-carbon-high"]),
        );
        st.remote_workers.insert(
            "monordinateur".into(),
            super::RemoteWorkerConnection {
                identity: bridget_transport::protocol::WorkerIdentity {
                    worker_id: "worker-monordinateur".into(),
                    machine_id: "monordinateur".into(),
                    provisioning_revision: 1,
                },
                conn_id: "conn-mon".into(),
                epoch: "epoch-mon".into(),
                capabilities: Vec::new(),
                catalogues: mon_cats,
                catalogue_refresh_id: "epoch-mon".into(),
                catalogue_refresh_at: None,
                contact: bridget_transport::protocol::WorkerContactState::Connected,
                last_contact: std::time::Instant::now(),
                last_contact_at: now,
            },
        );

        // Sur cartae : un modele Classe B (glm-5.4), qui ne doit PAS etre choisi pour machine_id=monordinateur.
        let mut cartae_cats = std::collections::HashMap::new();
        cartae_cats.insert("claude".into(), mk_cat("glm-cartae", &["glm-5.4"]));
        st.remote_workers.insert(
            "cartae".into(),
            super::RemoteWorkerConnection {
                identity: bridget_transport::protocol::WorkerIdentity {
                    worker_id: "worker-cartae".into(),
                    machine_id: "cartae".into(),
                    provisioning_revision: 1,
                },
                conn_id: "conn-cartae".into(),
                epoch: "epoch-cartae".into(),
                capabilities: Vec::new(),
                catalogues: cartae_cats,
                catalogue_refresh_id: "epoch-cartae".into(),
                catalogue_refresh_at: None,
                contact: bridget_transport::protocol::WorkerContactState::Connected,
                last_contact: std::time::Instant::now(),
                last_contact_at: now,
            },
        );

        let mut pv_del = sample_auto("preverify");
        pv_del.engine = None;
        pv_del.model = None;
        pv_del.machine_id = Some("monordinateur".into());
        let found_b = super::native_delegation::resolve_capability_class_excluding_pub(
            &st,
            &mut pv_del,
            bridget_transport::protocol::CapabilityClass::B,
            &["claude"],
        );
        assert!(
            !found_b && pv_del.model.is_none(),
            "aucun candidat Classe B sur monordinateur : doit retourner false pour fail-open propre"
        );

        let mut s_del = sample_auto("verify");
        s_del.engine = None;
        s_del.model = None;
        s_del.machine_id = Some("monordinateur".into());
        let found_s = super::native_delegation::resolve_capability_class_excluding_pub(
            &st,
            &mut s_del,
            bridget_transport::protocol::CapabilityClass::S,
            &["claude"],
        );
        assert!(found_s);
        assert_eq!(s_del.engine.as_deref(), Some("antigravity"));
        assert_eq!(s_del.model.as_deref(), Some("gemini-4-carbon-high"));
    }

    /// Incident du 24/12/2026 : sur une machine sans GLM, le compte par défaut épuisé
    /// écartait les autres comptes de la famille et l'étape réussie échouait.
    #[test]
    fn exhausted_default_account_does_not_hide_another_measured_account() {
        let dir = std::env::temp_dir().join(format!("bg-acc-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let reg_path = dir.join("agents.json");
        let agent = json!({
            "command": "/bin/sh", "protocol": "codex_app_server", "forbidden_env": [], "pass_env": []
        });
        // Chaque compte a son propre dossier de profil, comme sur les vraies machines.
        let profile_b = dir.join("profil-b").to_string_lossy().into_owned();
        std::fs::create_dir_all(&profile_b).unwrap();
        let mut agent_b = agent.clone();
        agent_b["codex_home"] = json!(profile_b);
        agent_b["capabilities"] = json!({ "account_profiles": true });
        let connection = |id: &str, agent_type: &str| {
            json!({
                "connection_id": id, "machine_id": "berges", "engine": "codex",
                "agent_type": agent_type, "enabled": true
            })
        };
        let models = json!([{
            "model": "gpt-6.2-sol", "supported_efforts": ["high"],
            "default_effort": "high", "provenance": "declared"
        }]);
        let registry = json!({
            "agents": { "codex": agent, "account-codex-b": agent_b },
            "machines": { "berges": {
                "worker_id": "worker-berges", "enabled": true, "provisioning_revision": 1,
                "credential_fingerprint": "0000000000000000000000000000000000000000000000000000000000000001",
                "allowed_agent_types": ["codex", "account-codex-b"], "mappings": {}
            } },
            "routing_policy": {
                "version": 2, "revision": 1, "enabled": true,
                "machine_policies": { "berges": { "enabled": true } },
                "connections": [connection("conn-codex", "codex"), connection("conn-b", "account-codex-b")],
                "model_catalog": { "conn-codex": models, "conn-b": models }
            }
        });
        std::fs::write(&reg_path, registry.to_string()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
            std::fs::set_permissions(&profile_b, std::fs::Permissions::from_mode(0o700)).unwrap();
            std::fs::set_permissions(&reg_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        let label = format!("acc-{}", &uuid::Uuid::new_v4().to_string()[..4]);
        let (mut st, _config) = super::super::presence_tests::state_with_registered_agent(&label);
        st.host = "berges".into();
        st.registry = crate::registry::AgentRegistry::load_from_path(reg_path).unwrap();
        let now = unix_timestamp();
        // Les deux choix automatiques : vérificateur orthogonal, puis classe de modèle.
        let picks = |st: &DaemonState| {
            let excluded = ["cursor", "antigravity"];
            let family =
                super::super::native_delegation::pick_diverse_healthy_engine_pick_for_machine_pub(
                    st,
                    &excluded,
                    Some("berges"),
                )
                .map(|p| p.family);
            let mut del = sample_auto("choix");
            del.engine = None;
            del.model = None;
            del.machine_id = Some("berges".into());
            let found = super::super::native_delegation::resolve_capability_class_excluding_pub(
                st,
                &mut del,
                bridget_transport::protocol::CapabilityClass::A,
                &excluded,
            );
            (family, found)
        };
        st.provider_limits.record(
            "codex",
            bridget_transport::protocol::RateLimitFact {
                window: "primary/10080m".into(),
                status: "rejected".into(),
                resets_at: Some(now + 86_400),
                used_percent: Some(100),
                credits: None,
            },
            bridget_transport::protocol::RateLimitSource::CodexAppServer,
            now,
        );
        assert_eq!(
            picks(&st),
            (None, false),
            "autre compte jamais mesuré : prudence"
        );
        let usage = |percent: u8| {
            json!({ "version": 1, "entries": { "codex:berges:conn-b": {
                "engine": "codex", "machine_id": "berges", "connection_id": "conn-b", "profile_dir": profile_b,
                "observed_at": now - 60,
                "windows": { "primary/10080m": {
                    "window": "primary/10080m", "pool": null, "used_percent": percent,
                    "resets_at": now + 86_400,
                    "status": if percent >= 100 { "rate_limit_reached" } else { "available" },
                    "observed_at": now - 60
                } }
            } } })
            .to_string()
        };
        std::fs::write(dir.join("usage-quotas.json"), usage(13)).unwrap();
        assert_eq!(picks(&st), (Some("codex"), true));
        std::fs::write(dir.join("usage-quotas.json"), usage(100)).unwrap();
        assert_eq!(
            picks(&st),
            (None, false),
            "un compte épuisé n'est jamais choisi"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn incident463_resolve_capability_class_skips_exhausted_usage_cache_on_target_machine() {
        let label = format!("i463-{}", &uuid::Uuid::new_v4().to_string()[..4]);
        let (mut st, _config) = super::super::presence_tests::state_with_registered_agent(&label);
        st.host = "cartae".into();
        let now = unix_timestamp();

        // Ecrire usage-quotas.json a cote de st.registry.source() avec codex:monordinateur:default
        // a 100 % (rate_limit_reached) et claude:monordinateur sain (30 % utilise),
        // tout en laissant st.provider_limits vide en RAM (comme apres un redemarrage du demon).
        let cache_dir = st.registry.source().parent().unwrap();
        std::fs::create_dir_all(cache_dir).unwrap();
        let cache_path = cache_dir.join("usage-quotas.json");
        let cache_json = json!({
            "version": 1,
            "entries": {
                "codex:monordinateur:default": {
                    "engine": "codex",
                    "machine_id": "monordinateur",
                    "observed_at": now - 60,
                    "windows": {
                        "primary/10080m": {
                            "window": "primary/10080m",
                            "pool": null,
                            "used_percent": 100,
                            "resets_at": now + 86400,
                            "status": "rate_limit_reached",
                            "observed_at": now - 60
                        }
                    }
                },
                "claude:monordinateur:default:claude-mac": {
                    "engine": "claude",
                    "machine_id": "monordinateur",
                    "connection_id": "claude-mac",
                    "observed_at": now - 60,
                    "windows": {
                        "seven_day": {
                            "window": "seven_day",
                            "pool": null,
                            "used_percent": 30,
                            "resets_at": now + 86400,
                            "status": "available",
                            "observed_at": now - 60
                        }
                    }
                },
                "antigravity:monordinateur:default": {
                    "engine": "antigravity",
                    "machine_id": "monordinateur",
                    "observed_at": now - 60,
                    "windows": {
                        "3p": {
                            "window": "3p",
                            "pool": "3p",
                            "used_percent": 100,
                            "resets_at": now + 86400,
                            "status": "rate_limit_reached",
                            "observed_at": now - 60
                        },
                        "gemini": {
                            "window": "gemini",
                            "pool": "gemini",
                            "used_percent": 40,
                            "resets_at": now + 86400,
                            "status": "available",
                            "observed_at": now - 60
                        }
                    }
                }
            }
        });
        std::fs::write(&cache_path, serde_json::to_vec(&cache_json).unwrap()).unwrap();

        let mk_cat =
            |conn: &str, models: &[&str]| super::native_provider_catalogue::CachedCatalogue {
                sequence: 1,
                received: std::time::Instant::now(),
                received_at: now,
                value: bridget_transport::provider_catalogue::ProviderCatalogue {
                    connection_id: conn.into(),
                    definition_digest: "d".into(),
                    observed_at: now,
                    state: bridget_transport::provider_catalogue::CatalogueState::Observed,
                    account_scope: None,
                    models: models
                        .iter()
                        .map(|m| bridget_transport::provider_catalogue::CatalogueModel {
                            service_tiers_unavailable: false,
                            model: (*m).into(),
                            supported_efforts: vec!["medium".into(), "high".into()],
                            default_effort: Some("high".into()),
                            service_tiers: Vec::new(),
                            default_service_tier: None,
                        })
                        .collect(),
                    cause: None,
                },
            };

        let mut mon_cats = std::collections::HashMap::new();
        mon_cats.insert("codex".into(), mk_cat("codex-mac", &["gpt-6.2-sol"]));
        mon_cats.insert(
            "claude".into(),
            mk_cat("claude-mac", &["claude-sonnet-5-5"]),
        );
        mon_cats.insert(
            "antigravity".into(),
            mk_cat("antigravity-mac", &["gemini-4-neon"]),
        );
        st.remote_workers.insert(
            "monordinateur".into(),
            super::RemoteWorkerConnection {
                identity: bridget_transport::protocol::WorkerIdentity {
                    worker_id: "worker-monordinateur".into(),
                    machine_id: "monordinateur".into(),
                    provisioning_revision: 1,
                },
                conn_id: "conn-mon".into(),
                epoch: "epoch-mon".into(),
                capabilities: Vec::new(),
                catalogues: mon_cats,
                catalogue_refresh_id: "epoch-mon".into(),
                catalogue_refresh_at: None,
                contact: bridget_transport::protocol::WorkerContactState::Connected,
                last_contact: std::time::Instant::now(),
                last_contact_at: now,
            },
        );

        let mut del = sample_auto("tier-a-parix");
        del.engine = None;
        del.model = None;
        del.machine_id = Some("monordinateur".into());
        del.tier = Some(bridget_transport::protocol::CapabilityClass::A);
        let found = super::native_delegation::resolve_capability_class_excluding_pub(
            &st,
            &mut del,
            bridget_transport::protocol::CapabilityClass::A,
            &[],
        );
        assert!(found, "un modele sain Classe A existe sur monordinateur");
        assert_eq!(
            del.engine.as_deref(),
            Some("claude"),
            "codex (100% epuise dans usage-quotas.json) doit etre ecarte au profit de claude"
        );
        assert_eq!(del.model.as_deref(), Some("claude-sonnet-5-5"));

        // Verifier aussi l'isolation des pools Antigravity : 3p epuise ne doit pas bloquer gemini.
        let mut del_ag = sample_auto("tier-a-antigravity");
        del_ag.engine = None;
        del_ag.model = None;
        del_ag.machine_id = Some("monordinateur".into());
        del_ag.tier = Some(bridget_transport::protocol::CapabilityClass::A);
        let found_ag = super::native_delegation::resolve_capability_class_excluding_pub(
            &st,
            &mut del_ag,
            bridget_transport::protocol::CapabilityClass::A,
            &["claude"],
        );
        let _ = std::fs::remove_file(&cache_path);
        assert!(
            found_ag,
            "antigravity pool gemini doit rester eligible malgre 3p epuise"
        );
        assert_eq!(del_ag.engine.as_deref(), Some("antigravity"));
        assert_eq!(del_ag.model.as_deref(), Some("gemini-4-neon"));
    }

    #[test]
    fn incident465_offline_parent_graph_exec_uses_attested_origin_host_instead_of_master_disk() {
        let label = format!("i465-{}", &uuid::Uuid::new_v4().to_string()[..4]);
        let (mut st, _config) = super::super::presence_tests::state_with_registered_agent(&label);
        st.host = "cartae".into();
        let owner = "0caf843a-96fa-49b3-9bac-d4af07097d19";
        let instance = "7a78b5a9-eaf0-41b0-9521-e779aed8426a";
        let synth_conn = "graph-exec:graph-bc62:verify-t0-i1";
        let comm_project = bridget_transport::protocol::CommunicationProject {
            host: "monordinateur".into(),
            root: "/Users/moi/Nextcloud/10.Scripts/73.parix/.git".into(),
        };

        // Simuler un redemarrage T3 Code : aucune route live dans st.router pour `owner`,
        // mais l'execution de graphe est en cours avec `graph_exec_identities` atteste.
        assert!(st.router.get_agent(owner).is_none());
        st.graph_exec_identities.insert(
            synth_conn.into(),
            (owner.into(), instance.into(), Some(comm_project)),
        );

        assert_eq!(
            super::super::origin_proof::foreign_host(&st, owner).unwrap(),
            Some("monordinateur".to_string()),
            "un parent de graphe hors ligne ne doit jamais retomber sur st.host (cartae)"
        );
        assert_eq!(
            super::super::origin_proof::host_for_owner(&st, owner).unwrap(),
            "monordinateur"
        );

        let parent: bridget_transport::protocol::ProviderPermissions =
            serde_json::from_value(json!({
                "version": 1,
                "source": "provider_turn",
                "run_id": "run:thread:49d1:7047",
                "provider_session_id": "e1bf885e",
                "provider_instance_id": "antigravity",
                "revision": 3,
                "driver": "acp",
                "cwd": "/Users/moi/Nextcloud/10.Scripts/73.parix",
                "runtime_mode": "full-access",
                "interaction_mode": "default",
                "provider_policy": { "kind": "acp", "permission_mode": "full-access" }
            }))
            .unwrap();
        let source = bridget_transport::protocol::WorkerSourceBase {
            cwd: "/Users/moi/Nextcloud/10.Scripts/73.parix".into(),
            expected_base_commit: Some("6847a8cc6b2188dd9b970c03cb4e3d23fc7e42eb".into()),
            workspace: Some(bridget_transport::protocol::WorkspaceRequest::CommitView {}),
            workload: bridget_transport::protocol::AutoDelegateWorkload::General,
        };

        let state_arc = Arc::new(Mutex::new(st));
        // Sans worker monordinateur connecte, origin_proof::sources doit renvoyer
        // origin_worker_unavailable (transitoire, retente par ConvergenceVerify),
        // jamais Ok(None) qui executerait canonicalize() sur le disque Linux de cartae.
        let res = super::super::origin_proof::sources(
            &state_arc,
            owner,
            &parent,
            Some(source.clone()),
            None,
        );
        assert_eq!(
            res.err().as_deref(),
            Some("origin_worker_unavailable"),
            "la preuve source doit viser le worker monordinateur et jamais le disque du maitre"
        );

        // Si le parent est revoque, la preuve doit echouer fail-closed (origin_binding_unavailable).
        {
            let st_guard = state_arc.lock().unwrap();
            st_guard
                .delegation_store
                .grant_agent(
                    owner,
                    instance,
                    std::path::Path::new("/Users/moi/Nextcloud/10.Scripts/73.parix"),
                    bridget_transport::protocol::SpawnPosture::Discovery,
                    true,
                )
                .unwrap();
        }
        let revoked_res =
            super::super::origin_proof::sources(&state_arc, owner, &parent, Some(source), None);
        assert_eq!(
            revoked_res.err().as_deref(),
            Some("origin_binding_unavailable"),
            "un parent revoque doit etre refuse fail-closed meme via graph_exec_identities"
        );
    }

    #[test]
    fn incident458_failed_producer_waits_bounded_for_git_workspace_report_and_refreshes_retroactively()
     {
        let label = format!("inc458-git-{}", &uuid::Uuid::new_v4().to_string()[..8]);
        let (st, _config) = super::super::presence_tests::state_with_registered_agent(&label);
        let now = 1_796_646_850_i64;
        let base_sha = "de01cb9bb13d1bb2240c76ba35ef0bf7eea596d7";

        let mut prod = crate::delegation::lineage_test_task(
            "3b053ef8-18bb-44a0-9df9-bc53c346e133",
            "owner-parix",
            "inst-owner",
            "inst-owner",
            "child-3b053ef8",
            None,
            "failed",
            now,
        );
        prod.completed_at = Some(now);
        prod.reply_timeout = Some(7200);
        prod.mission_issued_at = Some(now - 7200);
        prod.mission_deadline_at = Some(now);
        prod.cleanup_done = false;
        prod.workspace_report_mission = None;
        prod.error = Some("livraison échouée: timeout ACP pour session/prompt".into());
        prod.workspace = Some(crate::delegation::WorkspaceRecord {
            strategy: crate::delegation::WorkspaceStrategy::Worktree,
            state: crate::delegation::WorkspaceState::Active,
            toplevel: "/Users/moi/Nextcloud/10.Scripts/73.parix".into(),
            path: "/Users/moi/Nextcloud/10.Scripts/73.parix/.worktrees/3b053ef8".into(),
            branch: "bridget/3b053ef8".into(),
            base_commit: base_sha.into(),
            head_commit: None,
            branch_commit: None,
            head_on_branch: None,
            commit_count: None,
            commits: Vec::new(),
            truncated: false,
            dirty: None,
            commit_view: None,
        });
        st.delegation_store
            .insert(&prod, "req-tunnels-458", b"c-458")
            .unwrap();

        let mut verify_del = sample_auto("verify");
        verify_del.engine = None;
        let step = NativeGraphStepRecord {
            step_id: "tunnels_p3_ouvrages_3d".into(),
            depends_on: Vec::new(),
            when: GraphStepCondition::AllSucceeded,
            when_outcomes: Vec::new(),
            pass_dependency_results: false,
            model_tier: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            base_from_step: None,
            origin_base_commit: Some(base_sha.into()),
            blackboard_reads: Vec::new(),
            blackboard_writes: Vec::new(),
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            delegation: sample_auto("produce"),
            state: "running".into(),
            task_id: Some(prod.task_id.clone()),
            error: None,
            error_detail: None,
            result_excerpt: None,
            factual_summary: None,
            started_at: Some(now - 7200),
            finished_at: None,
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
            convergence: Some(GraphConvergenceLoop {
                max_iterations: 3,
                verify: verify_del,
                different_provider: true,
                stop_on_stagnation: true,
                gate: None,
                escalation: None,
                pre_verify: None,
            }),
            convergence_state: Some(NativeGraphConvergenceState {
                current_iteration: 1,
                max_iterations: 3,
                total_max_iterations: 3,
                stop_on_stagnation: true,
                phase: "producing".into(),
                escalation_tier: 0,
                tier_escalated: false,
                escalated_from_reason: None,
                producer_task_id: Some(prod.task_id.clone()),
                prior_producer_task_ids: Vec::new(),
                producer_expected_round: 1,
                verifier_task_id: None,
                last_producer_commit: None,
                last_blocking_fingerprint: None,
                seen_commits: Vec::new(),
                seen_blocking_fingerprints: Vec::new(),
                gate_runs: 0,
                gate_failures: 0,
                gate_saved_verifier_calls: 0,
                stagnation_saved_iterations: 0,
                metrics_recorded: false,
                outcome: None,
                iterations: Vec::new(),
                escalation_candidates: Vec::new(),
                winning_candidate_id: None,
                candidates_cancelled: 0,
                verifier_start_retries: 0,
                verifier_capacity_waits: 0,
                verifier_retry_after: None,
                verifier_exhausted_families: Vec::new(),
                gate_transient_retries: 0,
                gate_retry_after: None,
                pre_verify_completed_iteration: 0,
                pre_verify_active: false,
            }),
            map: None,
            map_state: None,
            metrics_recorded: false,
        };

        let mut graph = NativeGraphRecord {
            graph_id: "graph-f33c0acd".into(),
            owner: "owner-parix".into(),
            owner_instance: "inst-owner".into(),
            request_id: "req-graph-458".into(),
            title: None,
            roadmap_ref: None,
            bridget_build_id: String::new(),
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            budget_usage: NativeGraphBudgetUsage::default(),
            on_complete_handoff: None,
            handoff_receipt: None,
            on_approve_land: None,
            land_receipt: None,
            blackboard: std::collections::BTreeMap::new(),
            state: "running".into(),
            topological_order: vec!["tunnels_p3_ouvrages_3d".into()],
            steps: vec![step],
            attested_permissions: None,
            parent_thread: None,
            communication_project: None,
            notice_sent: false,
            canonical: Vec::new(),
            created_at: now - 7200,
            updated_at: now,
        };

        // 1) 2 secondes apres l'echec, le worker n'a pas encore renvoye le rapport Git : l'etape patiente.
        let (changed_early, _) = sync_steps_from_tasks(&st, &mut graph, now + 2);
        assert!(!changed_early);
        assert_eq!(graph.steps[0].state, "running");

        // 2) A now + 3, le worker renvoie le rapport Git avec 17 fichiers modifies (`dirty = true`).
        let mission_id = prod.mission.clone();
        if let Some(ws) = prod.workspace.as_mut() {
            ws.state = crate::delegation::WorkspaceState::Kept;
            ws.head_commit = Some(base_sha.into());
            ws.branch_commit = Some(base_sha.into());
            ws.head_on_branch = Some(true);
            ws.commit_count = Some(0);
            ws.dirty = Some(true);
        }
        prod.workspace_report_mission = Some(mission_id);
        prod.cleanup_done = true;
        st.delegation_store.save(&prod).unwrap();

        let (changed_ready, _) = sync_steps_from_tasks(&st, &mut graph, now + 3);
        assert!(changed_ready);
        assert_eq!(graph.steps[0].state, "failed");
        assert!(
            graph.steps[0]
                .error
                .as_deref()
                .unwrap_or("")
                .contains("7200 secondes est écoulé. (mission_reply_timeout)"),
            "l'erreur doit expliciter le budget reply_timeout atteint : {:?}",
            graph.steps[0].error
        );
        let fs = graph.steps[0].factual_summary.as_ref().unwrap();
        assert_eq!(fs.pointer("/git/report_status"), Some(&json!("observed")));
        assert_eq!(fs.pointer("/git/uncommitted_changes"), Some(&json!(true)));

        // 3) Rattrapage retroactif d'un graphe historique deja fige sur `unavailable`.
        graph.steps[0].factual_summary = Some(json!({
            "git": { "report_status": "unavailable" },
            "stop_confirmed": false
        }));
        let (refreshed, _) = sync_steps_from_tasks(&st, &mut graph, now + 30);
        assert!(refreshed);
        let fs_after = graph.steps[0].factual_summary.as_ref().unwrap();
        assert_eq!(
            fs_after.pointer("/git/report_status"),
            Some(&json!("observed"))
        );
        assert_eq!(
            fs_after.pointer("/git/uncommitted_changes"),
            Some(&json!(true))
        );
        assert_eq!(fs_after.get("stop_confirmed"), Some(&json!(true)));
    }

    #[test]
    fn incident459_graph_retries_verifier_on_remote_execution_ended_and_enriches_producer_error() {
        assert!(is_transient_verifier_start_failure(Some(
            "remote_execution_ended"
        )));
        assert!(is_transient_verifier_start_failure(Some("unreachable")));

        let mut prod = crate::delegation::lineage_test_task(
            "ee882732-cab3-43b7-b59f-e6b5521dc5f5",
            "owner-parix",
            "inst-owner",
            "inst-owner",
            "child-ee882732",
            None,
            "failed",
            1_796_654_102,
        );
        prod.error = Some("remote_execution_ended".into());
        let enriched = enrich_step_terminal_error(&prod, || "producer_task_failed".into());
        assert!(
            enriched.contains("remote_execution_ended")
                && enriched.contains("commits et modifications du worktree conservés")
                && !enriched.contains('\u{2014}')
                && !enriched.contains('\u{2013}'),
            "erreur enrichie inattendue : {enriched}"
        );
    }

    #[test]
    fn spec326_lot6_map_convergence_error_guides_git_join_pattern_without_forbidden_dashes() {
        let mut both = sample_step("map_lots", &[], "Traiter les modules");
        both.map = Some(GraphMapSpec {
            items: vec!["mod_a".into(), "mod_b".into()],
            max_concurrency: 2,
            reuse_workers: true,
            fail_fast: false,
        });
        both.convergence = Some(GraphConvergenceLoop {
            verify: sample_auto("verify"),
            max_iterations: 2,
            stop_on_stagnation: true,
            different_provider: true,
            gate: None,
            escalation: None,
            pre_verify: None,
        });
        let (code, msg) = validate_and_order_graph(&DelegateGraphRequest {
            request_id: "lot6-map-guide".into(),
            title: None,
            roadmap_ref: None,
            on_failure: GraphFailurePolicy::StopDependents,
            notify_policy: GraphNotifyPolicy::OnGraphDoneOrFailure,
            budget: None,
            on_complete_handoff: None,
            steps: vec![both],
            on_approve_land: None,
        })
        .unwrap_err();
        assert_eq!(code, "graph_invalid");
        assert!(msg.contains("merge_from_steps: ['map_lots']"), "{msg}");
        assert!(msg.contains("git_join_only: true"), "{msg}");
        assert!(
            !msg.contains('\u{2014}') && !msg.contains('\u{2013}'),
            "{msg}"
        );
    }

    #[test]
    fn spec497_soft_pinned_step_fails_over_to_another_engine_on_usage_limit() {
        let mut task = crate::delegation::lineage_test_task(
            "t-497", "o", "i", "i", "c-497", None, "failed", 10,
        );
        task.error = Some("usage_limit".into());
        let mk = |d: &AutoDelegateV2| NativeGraphStepRecord {
            step_id: "v1_1_observatoire".into(),
            depends_on: Vec::new(),
            base_from_step: None,
            origin_base_commit: None,
            when: GraphStepCondition::default(),
            when_outcomes: Vec::new(),
            pass_dependency_results: false,
            model_tier: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            blackboard_reads: Vec::new(),
            blackboard_writes: Vec::new(),
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            metrics_recorded: false,
            delegation: d.clone(),
            convergence: None,
            convergence_state: None,
            map: None,
            map_state: None,
            state: "running".into(),
            task_id: Some("d0eb5ab7".into()),
            error: None,
            error_detail: None,
            result_excerpt: None,
            factual_summary: None,
            started_at: Some(1_796_722_645),
            finished_at: None,
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
        };
        let mut d = sample_auto("Lot");
        d.engine = Some("codex".into());
        d.tier = None;
        d.pin = serde_json::from_value(
            serde_json::json!({"model":"gpt-5","reason":"préférence du lot","strict":false}),
        )
        .ok();
        assert!(d.pin.is_some(), "pin souple construit");
        // Depuis 6bc410b7 : un pin souple moteur/modele ne change jamais de fournisseur
        // sans `quota_fallback_authorized=true`.
        let mut unauthorized = mk(&d);
        assert!(!try_schedule_flex_step_quota_failover(
            &mut unauthorized,
            &task
        ));
        d.quota_fallback_authorized = Some(true);
        let mut step = mk(&d);
        assert!(try_schedule_flex_step_quota_failover(&mut step, &task));
        assert_eq!(step.state, "waiting_dependencies");
        assert!(step.delegation.engine.is_none() && step.delegation.pin.is_none());
        d.pin = serde_json::from_value(
            serde_json::json!({"model":"gpt-5","reason":"exigence matérielle","strict":true}),
        )
        .ok();
        let mut strict = mk(&d);
        assert!(!try_schedule_flex_step_quota_failover(&mut strict, &task));

        // Lot 504 : si une etape a pin souple vise un modele + une machine/compte, le premier repli
        // relache uniquement la machine/compte en conservant le modele demande ; le second repli
        // seulement bascule vers un autre fournisseur.
        let mut hosted = sample_auto("Lot");
        hosted.engine = Some("antigravity".into());
        hosted.model = Some("gemini-4-carbon-high".into());
        hosted.machine_id = Some("cartae".into());
        hosted.connection_id = Some("account-antigravity-invitee-cartae".into());
        hosted.tier = None;
        hosted.pin = serde_json::from_value(serde_json::json!({
            "model": "gemini-4-carbon-high",
            "machine_id": "cartae",
            "reason": "Contradicteur Carbon",
            "strict": false
        }))
        .ok();
        let mut hosted_step = mk(&hosted);
        assert!(try_schedule_flex_step_quota_failover(
            &mut hosted_step,
            &task
        ));
        assert_eq!(
            hosted_step.delegation.engine.as_deref(),
            Some("antigravity")
        );
        assert_eq!(
            hosted_step.delegation.model.as_deref(),
            Some("gemini-4-carbon-high")
        );
        assert!(hosted_step.delegation.machine_id.is_none());
        assert!(hosted_step.delegation.connection_id.is_none());
        assert!(hosted_step.delegation.pin.as_ref().is_some_and(
            |p| p.machine_id.is_none() && p.model.as_deref() == Some("gemini-4-carbon-high")
        ));
        // Second repli si toute la flotte echoue sur ce modele : relache moteur et modele,
        // uniquement avec l'autorisation explicite (6bc410b7).
        hosted_step.state = "running".into();
        hosted_step.task_id = Some("t-504-2".into());
        let mut hosted_unauthorized = hosted_step.clone();
        assert!(!try_schedule_flex_step_quota_failover(
            &mut hosted_unauthorized,
            &task
        ));
        hosted_step.delegation.quota_fallback_authorized = Some(true);
        assert!(try_schedule_flex_step_quota_failover(
            &mut hosted_step,
            &task
        ));
        assert!(hosted_step.delegation.engine.is_none());
        assert!(hosted_step.delegation.model.is_none());
        assert!(hosted_step.delegation.pin.is_none());
    }

    #[test]
    fn incident470_flex_tier_step_retries_on_usage_limit_and_pinned_step_never_substitutes() {
        let mut flex_step = NativeGraphStepRecord {
            step_id: "v1_1_observatoire".into(),
            depends_on: Vec::new(),
            base_from_step: None,
            origin_base_commit: None,
            when: GraphStepCondition::default(),
            when_outcomes: Vec::new(),
            pass_dependency_results: false,
            model_tier: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            blackboard_reads: Vec::new(),
            blackboard_writes: Vec::new(),
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            metrics_recorded: false,
            delegation: {
                let mut d = sample_auto("Implémenter v1_1");
                d.request_id = "graph-suprematie:v1_1".into();
                d.tier = Some(bridget_transport::protocol::CapabilityClass::A);
                d.engine = None;
                d.agent_type = None;
                d.model = None;
                d.pin = None;
                d
            },
            convergence: None,
            convergence_state: None,
            map: None,
            map_state: None,
            state: "running".into(),
            task_id: Some("d0eb5ab7".into()),
            error: None,
            error_detail: None,
            result_excerpt: None,
            factual_summary: None,
            started_at: Some(1_796_722_645),
            finished_at: None,
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
        };
        let mut failed_task = crate::delegation::lineage_test_task(
            "d0eb5ab7",
            "owner-parix",
            "inst-owner",
            "inst-owner",
            "child-d0eb5ab7",
            None,
            "failed",
            1_796_722_653,
        );
        failed_task.error = Some(r#"{"code":"usage_limit","limit_reset_at":1796724781}"#.into());

        // 1er echec usage_limit sur etape flexible tier A sans commit -> bascule auto (-qfb1).
        assert!(try_schedule_flex_step_quota_failover(
            &mut flex_step,
            &failed_task
        ));
        assert_eq!(flex_step.state, "waiting_dependencies");
        assert_eq!(flex_step.task_id, None);
        assert_eq!(
            flex_step.delegation.request_id,
            "graph-suprematie:v1_1-qfb1"
        );

        // 2e echec -> bascule auto (-qfb2).
        flex_step.state = "running".into();
        flex_step.task_id = Some("second-tid".into());
        assert!(try_schedule_flex_step_quota_failover(
            &mut flex_step,
            &failed_task
        ));
        assert_eq!(
            flex_step.delegation.request_id,
            "graph-suprematie:v1_1-qfb2"
        );

        // 3e echec -> borne atteinte (MAX_STEP_QUOTA_FAILOVERS = 2), pas de boucle infinie.
        flex_step.state = "running".into();
        flex_step.task_id = Some("third-tid".into());
        assert!(!try_schedule_flex_step_quota_failover(
            &mut flex_step,
            &failed_task
        ));

        // Etape avec moteur/modele epingle -> aucune substitution silencieuse.
        let mut pinned_step = flex_step.clone();
        pinned_step.delegation.request_id = "graph-suprematie:pinned".into();
        pinned_step.delegation.model = Some("gpt-6.2-sol".into());
        assert!(!try_schedule_flex_step_quota_failover(
            &mut pinned_step,
            &failed_task
        ));
    }

    #[test]
    fn incident471_resolve_capability_class_prefers_high_headroom_over_low_claude_max() {
        let label = format!("i471-{}", &uuid::Uuid::new_v4().to_string()[..4]);
        let (mut st, _config) = super::super::presence_tests::state_with_registered_agent(&label);
        st.host = "cartae".into();
        let now = unix_timestamp();
        let cache_dir = st.registry.source().parent().unwrap().to_path_buf();
        std::fs::create_dir_all(&cache_dir).unwrap();
        let cache_path = cache_dir.join("usage-quotas.json");
        // Scenario reel : Claude Max est en reserve basse (74 % utilise = 26 % restant),
        // Antigravity Gemini est tres disponible (8 % utilise = 92 % restant),
        // et Antigravity 3p (Claude Sonnet) est disponible (17 % utilise = 83 % restant).
        let cache_json = json!({
            "version": 1,
            "entries": {
                "claude:monordinateur:default": {
                    "engine": "claude",
                    "machine_id": "monordinateur",
                    "agent_type": "claude-mac",
                    "connection_id": "claude-mac",
                    "account_email": "compte-b@example.com",
                    "logged_in": true,
                    "source": "claude_oauth_usage",
                    "observed_at": now - 60,
                    "windows": {
                        "seven_day": {
                            "window": "seven_day",
                            "used_percent": 74,
                            "resets_at": now + 400_000,
                            "status": "allowed",
                            "observed_at": now - 60
                        }
                    }
                },
                "antigravity:monordinateur:default": {
                    "engine": "antigravity",
                    "machine_id": "monordinateur",
                    "agent_type": "antigravity-mac",
                    "connection_id": "antigravity-mac",
                    "account_email": "compte-d@example.com",
                    "logged_in": true,
                    "source": "antigravity_cli_usage",
                    "observed_at": now - 60,
                    "windows": {
                        "gemini-weekly": {
                            "window": "gemini-weekly",
                            "pool": "Gemini",
                            "used_percent": 8,
                            "resets_at": now + 400_000,
                            "status": "available",
                            "observed_at": now - 60
                        },
                        "3p-weekly": {
                            "window": "3p-weekly",
                            "pool": "Claude/GPT",
                            "used_percent": 17,
                            "resets_at": now + 400_000,
                            "status": "available",
                            "observed_at": now - 60
                        }
                    }
                }
            }
        });
        std::fs::write(&cache_path, serde_json::to_vec_pretty(&cache_json).unwrap()).unwrap();

        // Les deux familles proposées par Antigravity doivent concourir en classe A.
        let mk_cat =
            |conn: &str, models: &[&str]| super::native_provider_catalogue::CachedCatalogue {
                sequence: 1,
                received: std::time::Instant::now(),
                received_at: now,
                value: bridget_transport::provider_catalogue::ProviderCatalogue {
                    connection_id: conn.into(),
                    definition_digest: "d".into(),
                    observed_at: now,
                    state: bridget_transport::provider_catalogue::CatalogueState::Observed,
                    account_scope: None,
                    models: models
                        .iter()
                        .map(|m| bridget_transport::provider_catalogue::CatalogueModel {
                            service_tiers_unavailable: false,
                            model: (*m).into(),
                            supported_efforts: vec!["medium".into(), "high".into()],
                            default_effort: Some("high".into()),
                            service_tiers: Vec::new(),
                            default_service_tier: None,
                        })
                        .collect(),
                    cause: None,
                },
            };
        let mut mon_cats = std::collections::HashMap::new();
        mon_cats.insert(
            "claude".into(),
            mk_cat("claude-mac", &["claude-sonnet-5-5"]),
        );
        mon_cats.insert(
            "antigravity".into(),
            mk_cat(
                "antigravity-mac",
                &["gemini-4-neon", "claude-sonnet-5-5-extended"],
            ),
        );
        st.remote_workers.insert(
            "monordinateur".into(),
            super::RemoteWorkerConnection {
                identity: bridget_transport::protocol::WorkerIdentity {
                    worker_id: "worker-monordinateur".into(),
                    machine_id: "monordinateur".into(),
                    provisioning_revision: 1,
                },
                conn_id: "conn-mon".into(),
                epoch: "epoch-mon".into(),
                capabilities: Vec::new(),
                catalogues: mon_cats,
                catalogue_refresh_id: "epoch-mon".into(),
                catalogue_refresh_at: None,
                contact: bridget_transport::protocol::WorkerContactState::Connected,
                last_contact: std::time::Instant::now(),
                last_contact_at: now,
            },
        );

        let mut del = sample_auto("Implémenter lot standard A");
        del.machine_id = Some("monordinateur".into());
        del.engine = None;
        del.model = None;
        let found = super::native_delegation::resolve_capability_class_excluding_pub(
            &st,
            &mut del,
            bridget_transport::protocol::CapabilityClass::A,
            &[],
        );
        assert!(found);
        assert_eq!(
            del.engine.as_deref(),
            Some("antigravity"),
            "Antigravity (92 % / 83 % restants) doit passer avant Claude Max (26 % restants) : {del:?}"
        );
        // En excluant la famille Gemini (relecture croisee), Antigravity Claude Sonnet (83 %)
        // doit encore passer avant Claude Max (26 %).
        let mut del_rev = sample_auto("Relecture croisee A");
        del_rev.machine_id = Some("monordinateur".into());
        del_rev.engine = None;
        del_rev.model = None;
        let found_rev = super::native_delegation::resolve_capability_class_excluding_pub(
            &st,
            &mut del_rev,
            bridget_transport::protocol::CapabilityClass::A,
            &["antigravity"],
        );
        assert!(found_rev);
        assert_eq!(del_rev.engine.as_deref(), Some("antigravity"));
        assert_eq!(del_rev.model.as_deref(), Some("claude-sonnet-5-5-extended"));
        let _ = std::fs::remove_file(&cache_path);
    }

    #[test]
    fn joined_project_uses_the_mapped_git_store_on_the_coordinator() {
        let dir = std::env::temp_dir().join(format!("bridget-git-join-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let repo = dir.join("mirror.git");
        let checkout = dir.join("checkout");
        assert!(
            std::process::Command::new("git")
                .args(["init", "--quiet", "--bare"])
                .arg(&repo)
                .status()
                .unwrap()
                .success()
        );
        std::fs::create_dir(&checkout).unwrap();
        std::fs::write(
            checkout.join(".git"),
            format!("gitdir: {}\n", repo.display()),
        )
        .unwrap();
        let registry = crate::registry::AgentRegistry::from_json(
            &json!({"machines":{"cartae":{
                "enabled":true,"worker_id":"worker-cartae","provisioning_revision":1,
                "credential_fingerprint":"0000000000000000000000000000000000000000000000000000000000000001",
                "mappings":{"auto-parix":{
                    "source_host":"mac","source_root":"/Users/moi/parix",
                    "remote_root":repo,"expected_git_identity":repo,"mapping_revision":1
                }}
            }}})
            .to_string(),
            dir.join("agents.json"),
        )
        .unwrap();

        assert_eq!(
            joined_project_at(&registry, "cartae", &checkout, None).as_deref(),
            Some("auto-parix")
        );
        assert_eq!(
            joined_project_at(&registry, "cartae", &checkout, Some("other")),
            None
        );
        assert_eq!(joined_project_at(&registry, "other", &checkout, None), None);
        let mut lots = sample_auto("lots");
        lots.cwd = "/Users/moi/parix".into();
        lots.machine_id = Some("macbook-m1".into());
        let mut verify = sample_auto("verify");
        let probe =
            joined_verifier_probe(&registry, "cartae", Some("mac"), &lots, &verify).unwrap();
        assert_eq!(probe.machine_id.as_deref(), Some("cartae"));
        assert!(verify.machine_id.is_none());
        assert!(
            joined_verifier_probe(&registry, "cartae", Some("other"), &lots, &verify).is_none()
        );
        verify.machine_id = Some("macbook-m1".into());
        assert!(joined_verifier_probe(&registry, "cartae", Some("mac"), &lots, &verify).is_none());
        assert_eq!(verify.machine_id.as_deref(), Some("macbook-m1"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn spec473_git_join_remote_commit_source_covers_produce_verify_and_downstream_base_from_step() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-spec473-git-join-remote-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store = DelegationStore::open(&dir.join("bridget.db")).unwrap();

        let owner = "7a7ef2f2-0e3f-48c6-abae-4dbd03882a86";
        let sha_origin = "b09d7a932a68e0012accf0710ae9d162500ea4fc";
        let sha_up1 = "312a4315b8588f5053ecc5b0e520006cfcfa77e9";
        let sha_up2 = "299c3b404f879577c543a08f4a7d55a290a4af11";
        let sha_joined = "176c666a8d1a88e9e0b7b51ec2048ae8167b9391";
        let project_id = "auto-54c0347616de987c5493e28c7690a30a";

        let make_remote_task = |tid: &str, req: &str, head: &str, machine: &str| {
            let mut t = crate::delegation::lineage_test_task(
                tid,
                owner,
                "inst-parent",
                "inst-parent",
                &format!("child-{tid}"),
                Some(&format!("cinst-{tid}")),
                "result_available",
                100,
            );
            t.remote_placement = Some(bridget_transport::protocol::RemotePlacement {
                machine_id: machine.into(),
                worker_id: format!("worker-{machine}"),
                provisioning_revision: 1,
                project_id: project_id.into(),
                mapping_revision: 1,
                origin_host: "monordinateur".into(),
                origin_cwd: "/Users/moi/Nextcloud/10.Scripts/73.parix".into(),
                source_root_identity: format!(
                    "/home/moi/.local/share/bridget-projects/{project_id}/mirror.git"
                ),
                relative_cwd: ".".into(),
                execution_cwd: format!(
                    "/home/moi/.local/share/bridget-projects/{project_id}/repository/.worktrees/{tid}"
                ),
                base_commit: Some(sha_origin.into()),
                definition_digest: "def".into(),
                permission_digest: "perm".into(),
            });
            t.workspace = Some(crate::delegation::WorkspaceRecord {
                strategy: crate::delegation::WorkspaceStrategy::Worktree,
                commit_view: None,
                state: crate::delegation::WorkspaceState::Kept,
                toplevel: format!(
                    "/home/moi/.local/share/bridget-projects/{project_id}/repository"
                ),
                path: format!(
                    "/home/moi/.local/share/bridget-projects/{project_id}/repository/.worktrees/{tid}"
                ),
                branch: format!("bridget/{tid}"),
                base_commit: sha_origin.into(),
                head_commit: Some(head.into()),
                branch_commit: Some(head.into()),
                head_on_branch: Some(true),
                commit_count: Some(1),
                commits: vec![],
                truncated: false,
                dirty: Some(false),
            });
            store.insert(&t, req, req.as_bytes()).unwrap();
            t
        };

        let t1 = make_remote_task(
            "04221dd9-f5a5-453c-9b26-e3050fa5a29b",
            "req-v1-2",
            sha_up1,
            "cartae",
        );
        let t2 = make_remote_task(
            "c1e99f56-eef8-4ecc-a159-a28893cae1bc",
            "req-v1-4",
            sha_up2,
            "cartae",
        );

        let make_step = |step_id: &str, tid: Option<String>| NativeGraphStepRecord {
            step_id: step_id.into(),
            depends_on: Vec::new(),
            base_from_step: None,
            origin_base_commit: Some(sha_origin.into()),
            when: GraphStepCondition::default(),
            when_outcomes: Vec::new(),
            pass_dependency_results: false,
            model_tier: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            blackboard_reads: Vec::new(),
            blackboard_writes: Vec::new(),
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            metrics_recorded: false,
            delegation: {
                let mut d = sample_auto(step_id);
                d.cwd = "/Users/moi/Nextcloud/10.Scripts/73.parix".into();
                d.machine_id = Some("cartae".into());
                d.expected_base_commit = Some(sha_origin.into());
                d.workspace = Some(WorkspaceRequest::Worktree {
                    base_ref: Some(sha_origin.into()),
                    branch: None,
                });
                d
            },
            convergence: None,
            convergence_state: None,
            map: None,
            map_state: None,
            state: "completed".into(),
            task_id: tid,
            error: None,
            error_detail: None,
            result_excerpt: None,
            factual_summary: None,
            started_at: Some(100),
            finished_at: Some(200),
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
        };

        let s1 = make_step("v1_2_60fps_ultrawide", Some(t1.task_id.clone()));
        let s2 = make_step("v1_4_ombres_proxies_wasm", Some(t2.task_id.clone()));
        let mut s_join = make_step("join_v1_2_et_v1_4", None);
        s_join.depends_on = vec![s1.step_id.clone(), s2.step_id.clone()];
        s_join.merge_from_steps = vec![s1.step_id.clone(), s2.step_id.clone()];
        s_join.git_join_only = true;
        s_join.joined_commit = Some(sha_joined.into());
        s_join.state = "running".into();
        apply_commit_to_delegation(&mut s_join.delegation, Some(sha_joined));

        let steps = vec![s1, s2, s_join.clone()];

        // 1) Reprise produce-new apres echec de gate (incident exact Sentinelles 3D) :
        //    aucune producer_task_id, mais la source distante est retrouvee via merge_from_steps.
        let mut prod_new = s_join.delegation.clone();
        apply_commit_to_delegation(&mut prod_new, Some(sha_joined));
        let src_prod = resolve_joined_commit_source_for_step(
            &steps,
            &store,
            owner,
            &steps[2],
            steps[2].origin_base_commit.as_deref(),
            Some(sha_joined),
            &mut prod_new,
        )
        .expect("source distante attendue pour produce-new apres git_join_only");
        assert_eq!(src_prod.machine_id, "cartae");
        assert_eq!(src_prod.project_id, project_id);
        assert_eq!(src_prod.origin_base_commit.as_deref(), Some(sha_origin));
        assert_eq!(src_prod.produced_commit, sha_joined);
        let val_prod = super::native_delegation::routing_source_base_for_validation(
            &prod_new,
            Some(&src_prod),
        )
        .unwrap();
        assert_eq!(val_prod.expected_base_commit.as_deref(), Some(sha_origin));
        assert!(
            super::native_delegation::skip_project_preparation_for_producer(
                &prod_new,
                "cartae",
                Some(project_id),
                Some(&src_prod),
            )
        );

        // 2) Verificateur (CommitView) sans machine_id explicite : epingle automatiquement cartae.
        let mut verify_del = sample_auto("verify-join");
        verify_del.cwd = s_join.delegation.cwd.clone();
        verify_del.machine_id = None;
        verify_del.workspace = Some(WorkspaceRequest::CommitView {});
        apply_commit_to_delegation(&mut verify_del, Some(sha_joined));
        let src_ver = resolve_joined_commit_source_for_step(
            &steps,
            &store,
            owner,
            &steps[2],
            steps[2].origin_base_commit.as_deref(),
            Some(sha_joined),
            &mut verify_del,
        )
        .expect("source distante attendue pour le verificateur de git_join_only");
        assert_eq!(verify_del.machine_id.as_deref(), Some("cartae"));
        assert_eq!(src_ver.origin_base_commit.as_deref(), Some(sha_origin));

        // 3) Autre machine imposee par l'appelant -> respectee (renvoie None).
        let mut verify_other = sample_auto("verify-other");
        verify_other.cwd = s_join.delegation.cwd.clone();
        verify_other.machine_id = Some("macbook-m1".into());
        verify_other.workspace = Some(WorkspaceRequest::CommitView {});
        apply_commit_to_delegation(&mut verify_other, Some(sha_joined));
        assert!(
            resolve_joined_commit_source_for_step(
                &steps,
                &store,
                owner,
                &steps[2],
                steps[2].origin_base_commit.as_deref(),
                Some(sha_joined),
                &mut verify_other,
            )
            .is_none()
        );

        // 4) Etape aval chainee avec base_from_step vers le git_join_only -> retrouve sha_joined et cartae.
        let mut downstream = sample_auto("after-join");
        downstream.cwd = s_join.delegation.cwd.clone();
        downstream.machine_id = None;
        downstream.workspace = Some(WorkspaceRequest::Worktree {
            base_ref: None,
            branch: None,
        });
        let (p_commit, p_origin, p_src) = resolve_step_base_from_parent(
            &steps,
            &store,
            owner,
            "after_join",
            "join_v1_2_et_v1_4",
            &mut downstream,
        )
        .expect("base_from_step sur git_join_only doit reussir");
        assert_eq!(p_commit, sha_joined);
        assert_eq!(p_origin.as_deref(), Some(sha_origin));
        assert_eq!(downstream.machine_id.as_deref(), Some("cartae"));
        assert_eq!(
            p_src
                .expect("source distante aval attendue")
                .produced_commit,
            sha_joined
        );

        // 5) Deux taches amont sur deux machines differentes -> conflit propre (None).
        let t3 = make_remote_task(
            "99999999-eef8-4ecc-a159-a28893cae1bc",
            "req-other-m",
            sha_up2,
            "macbook-m1",
        );
        let mut mixed_steps = steps.clone();
        mixed_steps[1].task_id = Some(t3.task_id);
        let mut mixed_del = s_join.delegation.clone();
        assert!(
            resolve_joined_commit_source_for_step(
                &mixed_steps,
                &store,
                owner,
                &mixed_steps[2],
                mixed_steps[2].origin_base_commit.as_deref(),
                Some(sha_joined),
                &mut mixed_del,
            )
            .is_none()
        );

        // Une fusion neuve connaît son dépôt, même après relecture du graphe.
        mixed_steps[2].joined_placement = Some(NativeGraphJoinedPlacement {
            machine_id: "cartae".into(),
            project_id: Some(project_id.into()),
        });
        let mixed_steps: Vec<NativeGraphStepRecord> =
            serde_json::from_slice(&serde_json::to_vec(&mixed_steps).unwrap()).unwrap();
        let source = resolve_joined_commit_source_for_step(
            &mixed_steps,
            &store,
            owner,
            &mixed_steps[2],
            None,
            Some(sha_joined),
            &mut mixed_del,
        )
        .expect("le dépôt de la fusion reste la source après une fusion multi-hôte");
        assert_eq!(source.machine_id, "cartae");
        assert_eq!(source.project_id, project_id);
        assert_eq!(source.origin_base_commit.as_deref(), Some(sha_origin));
        assert_eq!(source.produced_commit, sha_joined);
        assert_eq!(mixed_del.machine_id.as_deref(), Some("cartae"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec474_class_routing_prefers_online_machines_over_offline_ones() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-spec474-online-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        // Les deux candidats sont en classe A pour isoler l'effet de la disponibilité.
        let reg_path = dir.join("agents.json");
        let reg_json = json!({
            "agents": {
                "codex-ines": {
                    "command": "/bin/sh",
                    "protocol": "codex_app_server",
                    "forbidden_env": [],
                    "pass_env": []
                },
                "antigravity-cartae": {
                    "command": "/bin/sh",
                    "protocol": "acp",
                    "forbidden_env": [],
                    "pass_env": []
                }
            },
            "machines": {
                "cartae": {
                    "worker_id": "worker-cartae",
                    "enabled": true,
                    "provisioning_revision": 1,
                    "credential_fingerprint": "0000000000000000000000000000000000000000000000000000000000000001",
                    "allowed_agent_types": ["antigravity-cartae"],
                    "mappings": {}
                },
                "ines": {
                    "worker_id": "worker-ines",
                    "enabled": true,
                    "provisioning_revision": 1,
                    "credential_fingerprint": "0000000000000000000000000000000000000000000000000000000000000002",
                    "allowed_agent_types": ["codex-ines"],
                    "mappings": {}
                }
            },
            "routing_policy": {
                "version": 2,
                "revision": 1,
                "enabled": true,
                "machine_policies": {
                    "cartae": { "enabled": true },
                    "ines": { "enabled": true }
                },
                "connections": [
                    {
                        "connection_id": "conn-codex-ines",
                        "machine_id": "ines",
                        "engine": "codex",
                        "agent_type": "codex-ines",
                        "enabled": true
                    },
                    {
                        "connection_id": "antigravity-cartae",
                        "machine_id": "cartae",
                        "engine": "antigravity",
                        "agent_type": "antigravity-cartae",
                        "enabled": true
                    }
                ],
                "model_catalog": {
                    "conn-codex-ines": [
                        { "model": "gpt-6.2-sol", "supported_efforts": ["high"], "default_effort": "high", "provenance": "declared" }
                    ],
                    "antigravity-cartae": [
                        { "model": "gemini-4-neon", "supported_efforts": [], "default_effort": null, "provenance": "declared" }
                    ]
                }
            }
        });
        std::fs::write(&reg_path, serde_json::to_string(&reg_json).unwrap()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
            let _ = std::fs::set_permissions(&reg_path, std::fs::Permissions::from_mode(0o600));
        }

        let (mut st, _cfg) = super::presence_tests::state_with_registered_agent("spec474");
        st.host = "cartae".into();
        st.registry = crate::registry::AgentRegistry::load_from_path(reg_path).unwrap();
        // `ines` n'est PAS dans st.remote_workers (hors ligne), tandis que `cartae` == st.host (en ligne).
        // Meme si `conn-codex-ines` est classe avant `antigravity-cartae` et dispose d'un quota inconnu/100 %,
        // la machine en ligne (`cartae` / `antigravity`) doit l'emporter.
        let mut del = sample_auto("Lot classe A sans machine_id");
        del.machine_id = None;
        del.engine = None;
        del.model = None;
        let found = super::native_delegation::resolve_capability_class_excluding_pub(
            &st,
            &mut del,
            bridget_transport::protocol::CapabilityClass::A,
            &[],
        );
        assert!(found);
        assert_eq!(del.engine.as_deref(), Some("antigravity"));
        assert_eq!(del.model.as_deref(), Some("gemini-4-neon"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec475_mapped_online_alternative_machines_lists_ready_hosts() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-spec475-alts-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let reg_path = dir.join("agents.json");
        let reg_json = json!({
            "agents": {
                "antigravity": {
                    "command": "/bin/sh",
                    "protocol": "acp",
                    "forbidden_env": [],
                    "pass_env": []
                }
            },
            "machines": {
                "cartae": {
                    "worker_id": "worker-cartae",
                    "enabled": true,
                    "provisioning_revision": 1,
                    "credential_fingerprint": "0000000000000000000000000000000000000000000000000000000000000001",
                    "allowed_agent_types": ["antigravity"],
                    "mappings": {
                        "auto-parix": {
                            "source_host": "monordinateur",
                            "source_root": "/Users/moi/Nextcloud/10.Scripts/73.parix",
                            "remote_root": "/home/moi/.local/share/bridget-projects/auto-parix/repository",
                            "expected_git_identity": "/home/moi/.local/share/bridget-projects/auto-parix/mirror.git",
                            "mapping_revision": 1
                        }
                    }
                },
                "monordinateur": {
                    "worker_id": "worker-monordinateur",
                    "enabled": true,
                    "provisioning_revision": 1,
                    "credential_fingerprint": "0000000000000000000000000000000000000000000000000000000000000002",
                    "allowed_agent_types": ["antigravity"],
                    "mappings": {
                        "auto-parix": {
                            "source_host": "monordinateur",
                            "source_root": "/Users/moi/Nextcloud/10.Scripts/73.parix",
                            "remote_root": "/Users/moi/Nextcloud/10.Scripts/73.parix",
                            "expected_git_identity": "https://github.com/guthubrx/parix.git",
                            "mapping_revision": 1
                        }
                    }
                },
                "ines": {
                    "worker_id": "worker-ines",
                    "enabled": true,
                    "provisioning_revision": 1,
                    "credential_fingerprint": "0000000000000000000000000000000000000000000000000000000000000003",
                    "allowed_agent_types": ["antigravity"],
                    "mappings": {
                        "auto-parix": {
                            "source_host": "monordinateur",
                            "source_root": "/Users/moi/Nextcloud/10.Scripts/73.parix",
                            "remote_root": "/home/moi/parix",
                            "expected_git_identity": "/home/moi/parix.git",
                            "mapping_revision": 1
                        }
                    }
                }
            }
        });
        std::fs::write(&reg_path, serde_json::to_string(&reg_json).unwrap()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
            let _ = std::fs::set_permissions(&reg_path, std::fs::Permissions::from_mode(0o600));
        }

        let (mut st, _cfg) = super::presence_tests::state_with_registered_agent("spec475");
        st.host = "cartae".into();
        st.registry = crate::registry::AgentRegistry::load_from_path(reg_path).unwrap();
        // `cartae` == st.host (en ligne), `ines` hors ligne -> seule `cartae` est annoncee.
        let alts = super::native_delegation::mapped_online_alternative_machines(
            &st,
            "monordinateur",
            "/Users/moi/Nextcloud/10.Scripts/73.parix",
            "monordinateur",
        );
        assert_eq!(alts, vec!["cartae".to_string()]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec519_base_from_step_reconciles_soft_pin_and_rejects_strict_machine_conflict() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-spec519-base-from-step-pin-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store = DelegationStore::open(&dir.join("bridget.db")).unwrap();

        let owner = "10ba16ab-0d67-4f22-adea-6437e0177d2e";
        let sha_origin = "56a53e01f1dfe24ab63180827a10954149416ffb";
        let sha_parent = "0f6c32288ca2a854e50b5439e913f8d83292ae7b";
        let project_id = "auto-54c0347616de987c5493e28c7690a30a";

        let mut parent_task = crate::delegation::lineage_test_task(
            "d2173156-98bf-415b-a091-92597cf0ae29",
            owner,
            "inst-parent",
            "inst-parent",
            "child-reunir-lots",
            Some("cinst-reunir-lots"),
            "result_available",
            100,
        );
        parent_task.remote_placement = Some(bridget_transport::protocol::RemotePlacement {
            machine_id: "cartae".into(),
            worker_id: "worker-cartae".into(),
            provisioning_revision: 1,
            project_id: project_id.into(),
            mapping_revision: 1,
            origin_host: "monordinateur".into(),
            origin_cwd: "/Users/moi/Nextcloud/10.Scripts/73.parix".into(),
            source_root_identity: format!(
                "/home/moi/.local/share/bridget-projects/{project_id}/mirror.git"
            ),
            relative_cwd: ".".into(),
            execution_cwd: format!(
                "/home/moi/.local/share/bridget-projects/{project_id}/repository/.worktrees/d2173156"
            ),
            base_commit: Some(sha_origin.into()),
            definition_digest: "def".into(),
            permission_digest: "perm".into(),
        });
        parent_task.workspace = Some(crate::delegation::WorkspaceRecord {
            strategy: crate::delegation::WorkspaceStrategy::Worktree,
            commit_view: None,
            state: crate::delegation::WorkspaceState::Kept,
            toplevel: format!("/home/moi/.local/share/bridget-projects/{project_id}/repository"),
            path: format!(
                "/home/moi/.local/share/bridget-projects/{project_id}/repository/.worktrees/d2173156"
            ),
            branch: "bridget/d2173156".into(),
            base_commit: sha_origin.into(),
            head_commit: Some(sha_parent.into()),
            branch_commit: Some(sha_parent.into()),
            head_on_branch: Some(true),
            commit_count: Some(1),
            commits: vec![],
            truncated: false,
            dirty: Some(false),
        });
        store
            .insert(&parent_task, "req-reunir-lots", b"req-reunir-lots")
            .unwrap();

        let parent_step = NativeGraphStepRecord {
            step_id: "reunir_lots".into(),
            depends_on: Vec::new(),
            base_from_step: None,
            origin_base_commit: Some(sha_origin.into()),
            when: GraphStepCondition::default(),
            when_outcomes: Vec::new(),
            pass_dependency_results: false,
            model_tier: None,
            owned_paths: Vec::new(),
            merge_from_steps: Vec::new(),
            git_join_only: false,
            joined_commit: None,
            joined_placement: None,
            blackboard_reads: Vec::new(),
            blackboard_writes: Vec::new(),
            blackboard_reads_injected: 0,
            blackboard_writes_applied: 0,
            metrics_recorded: false,
            delegation: {
                let mut d = sample_auto("reunir_lots");
                d.cwd = "/Users/moi/Nextcloud/10.Scripts/73.parix".into();
                d.machine_id = None;
                d.expected_base_commit = Some(sha_origin.into());
                d.workspace = Some(WorkspaceRequest::Worktree {
                    base_ref: Some(sha_origin.into()),
                    branch: Some("sol-3d-reunion-2".into()),
                });
                d
            },
            convergence: None,
            convergence_state: None,
            map: None,
            map_state: None,
            state: "completed".into(),
            task_id: Some(parent_task.task_id.clone()),
            error: None,
            error_detail: None,
            result_excerpt: None,
            factual_summary: None,
            started_at: Some(100),
            finished_at: Some(200),
            start_capacity_waits: 0,
            start_worker_waits: 0,
            start_not_before: None,
        };
        let steps = vec![parent_step];

        // 1) Pin souple (`strict: false`) vers `ksstore` alors que le parent a produit sur `cartae` :
        //    retire le pin machine en conflit, aligne `machine_id = cartae` et retourne `producer_source`.
        let mut soft_pin_del = sample_auto("formes_maillage");
        soft_pin_del.cwd = "/Users/moi/Nextcloud/10.Scripts/73.parix".into();
        soft_pin_del.machine_id = None;
        soft_pin_del.pin = Some(bridget_transport::protocol::DelegationPin {
            machine_id: Some("ksstore".into()),
            engine: None,
            model: None,
            reason: "preference machine ksstore pour les donnees".into(),
            strict: false,
        });
        soft_pin_del.workspace = Some(WorkspaceRequest::Worktree {
            base_ref: Some(sha_origin.into()),
            branch: Some("sol-3d-formes".into()),
        });
        let (commit, origin, ps) = resolve_step_base_from_parent(
            &steps,
            &store,
            owner,
            "formes_maillage",
            "reunir_lots",
            &mut soft_pin_del,
        )
        .expect("pin souple doit se reconcilier sur la machine du parent");
        assert_eq!(commit, sha_parent);
        assert_eq!(origin.as_deref(), Some(sha_origin));
        assert_eq!(soft_pin_del.machine_id.as_deref(), Some("cartae"));
        assert!(
            soft_pin_del.pin.is_none(),
            "le pin machine seul doit etre vide pour rester valide"
        );
        let ps = ps.expect("producer_source attendu sur cartae");
        assert_eq!(ps.machine_id, "cartae");
        assert_eq!(ps.produced_commit, sha_parent);
        assert_eq!(ps.origin_base_commit.as_deref(), Some(sha_origin));

        // 2) Pin souple mixte (`machine_id: ksstore` + `model: claude-opus-5`) :
        //    retire uniquement `pin.machine_id`, conserve `pin.model` valide et aligne `cartae`.
        let mut mixed_soft_del = sample_auto("formes_maillage_mixte");
        mixed_soft_del.cwd = "/Users/moi/Nextcloud/10.Scripts/73.parix".into();
        mixed_soft_del.machine_id = None;
        mixed_soft_del.pin = Some(bridget_transport::protocol::DelegationPin {
            machine_id: Some("ksstore".into()),
            engine: None,
            model: Some("claude-opus-5".into()),
            reason: "preference ksstore et modele opus".into(),
            strict: false,
        });
        mixed_soft_del.workspace = Some(WorkspaceRequest::Worktree {
            base_ref: Some(sha_origin.into()),
            branch: None,
        });
        let (_, _, ps_mixed) = resolve_step_base_from_parent(
            &steps,
            &store,
            owner,
            "formes_maillage_mixte",
            "reunir_lots",
            &mut mixed_soft_del,
        )
        .expect("pin souple mixte doit conserver le modele et aligner la machine");
        assert_eq!(mixed_soft_del.machine_id.as_deref(), Some("cartae"));
        let kept_pin = mixed_soft_del
            .pin
            .as_ref()
            .expect("pin.model doit rester present");
        assert!(kept_pin.validate().is_ok());
        assert_eq!(kept_pin.machine_id, None);
        assert_eq!(kept_pin.model.as_deref(), Some("claude-opus-5"));
        assert_eq!(
            ps_mixed.expect("producer_source mixte").machine_id,
            "cartae"
        );

        // 3) Pin strict (`strict: true`) vers `ksstore` alors que le parent a produit sur `cartae` :
        //    refus explicite `base_from_step_machine_conflict` (pas de `workspace_base_unavailable`).
        let mut strict_pin_del = sample_auto("formes_maillage_strict");
        strict_pin_del.cwd = "/Users/moi/Nextcloud/10.Scripts/73.parix".into();
        strict_pin_del.machine_id = None;
        strict_pin_del.pin = Some(bridget_transport::protocol::DelegationPin {
            machine_id: Some("ksstore".into()),
            engine: None,
            model: None,
            reason: "contrainte materielle stricte sur ksstore".into(),
            strict: true,
        });
        strict_pin_del.workspace = Some(WorkspaceRequest::Worktree {
            base_ref: Some(sha_origin.into()),
            branch: None,
        });
        let err = resolve_step_base_from_parent(
            &steps,
            &store,
            owner,
            "formes_maillage_strict",
            "reunir_lots",
            &mut strict_pin_del,
        )
        .expect_err("pin strict en conflit doit refuser explicitement");
        assert!(
            err.starts_with("base_from_step_machine_conflict:"),
            "erreur inattendue: {err}"
        );
        assert!(
            err.contains("cartae") && err.contains("ksstore"),
            "err={err}"
        );
        assert_eq!(
            strict_pin_del
                .pin
                .as_ref()
                .and_then(|p| p.machine_id.as_deref()),
            Some("ksstore"),
            "le pin strict ne doit pas etre ecrase"
        );

        // 4) `machine_id` explicite different sans pin -> refus explicite `base_from_step_machine_conflict`.
        let mut explicit_other_del = sample_auto("formes_maillage_explicit");
        explicit_other_del.cwd = "/Users/moi/Nextcloud/10.Scripts/73.parix".into();
        explicit_other_del.machine_id = Some("ksstore".into());
        explicit_other_del.workspace = Some(WorkspaceRequest::Worktree {
            base_ref: Some(sha_origin.into()),
            branch: None,
        });
        let err_explicit = resolve_step_base_from_parent(
            &steps,
            &store,
            owner,
            "formes_maillage_explicit",
            "reunir_lots",
            &mut explicit_other_del,
        )
        .expect_err("machine_id explicite different doit refuser explicitement");
        assert!(
            err_explicit.starts_with("base_from_step_machine_conflict:"),
            "erreur inattendue: {err_explicit}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod gate_environment_tests {
    use super::gate_environment_missing;

    #[test]
    fn echec_d_environnement_distingue_d_une_faute_du_producteur() {
        assert_eq!(
            gate_environment_missing(
                "Error: Cannot find module '/w/.worktrees/a/build/ville-rust-linux-x64.node'"
            )
            .as_deref(),
            Some("/w/.worktrees/a/build/ville-rust-linux-x64.node")
        );
        assert!(
            gate_environment_missing(
                "Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@guthubrx/mfa-kit' imported"
            )
            .is_some()
        );
        assert!(
            gate_environment_missing(
                "ENOENT: no such file or directory, open '/tmp/checkout/src/index.js'"
            )
            .is_none()
        );
        // Un module source relatif oublié par le producteur reste sa faute.
        assert!(gate_environment_missing("Cannot find module './src/ville/nouveau.js'").is_none());
        assert!(gate_environment_missing("✖ calcul : attendu 3, obtenu 4").is_none());
        // Paquet Python tiers absent dans la porte (ex. pytest système sans venv).
        assert_eq!(
            gate_environment_missing("E   ModuleNotFoundError: No module named 'shapely'")
                .as_deref(),
            Some("shapely")
        );
        assert_eq!(
            gate_environment_missing("ImportError: No module named 'scipy'").as_deref(),
            Some("scipy")
        );
        // Un sous-module ou dossier local du dépôt reste une faute du producteur.
        assert!(
            gate_environment_missing("E   ModuleNotFoundError: No module named 'src.voirie.ponts'")
                .is_none()
        );
        assert!(
            gate_environment_missing("E   ModuleNotFoundError: No module named 'tests'").is_none()
        );
        assert!(
            gate_environment_missing("E   ModuleNotFoundError: No module named '_local_helper'")
                .is_none()
        );
    }
}

#[cfg(test)]
mod verifier_calibration_tests {
    use super::verifier_families_below_threshold;

    #[test]
    fn relecteur_aberrant_ecarte_seulement_avec_assez_de_mesures() {
        let mut samples = Vec::new();
        for i in 0..30 {
            samples.push(("codex".to_string(), "gpt-6.2-sol".to_string(), i < 2));
            samples.push((
                "claude".to_string(),
                "claude-sonnet-5-5".to_string(),
                i < 24,
            ));
        }
        for _ in 0..5 {
            samples.push(("cursor".to_string(), "composer-2.5".to_string(), false));
        }
        let out = verifier_families_below_threshold(&samples);
        assert_eq!(out.len(), 1, "{out:?}");
        assert!(!out.iter().any(|f| f.contains("claude")));
        assert!(
            !out.iter().any(|f| f.contains("cursor")),
            "5 mesures ne suffisent pas"
        );
    }
}

#[cfg(test)]
mod verify_admission_hint_tests {
    use super::verify_admission_failure_hint;

    #[test]
    fn explique_le_placement_impose_par_le_producteur() {
        let hint = verify_admission_failure_hint(
            "routing_candidate_unavailable",
            None,
            Some("macbook-m1"),
        );
        assert!(
            hint.contains("macbook-m1") && hint.contains("vous n'avez pas demandé de machine"),
            "{hint}"
        );
        assert!(
            verify_admission_failure_hint(
                "routing_candidate_unavailable",
                Some("macbook-m1"),
                Some("macbook-m1")
            )
            .is_empty()
        );
        assert!(
            verify_admission_failure_hint("workspace_base_unavailable", None, None)
                .contains("verify.machine_id")
        );
    }
}

#[cfg(test)]
mod verifier_capacity_wait_tests {
    use super::{MAX_VERIFIER_CAPACITY_WAITS, verifier_capacity_wait_secs};

    #[test]
    fn cle_de_nouvelle_tentative_apres_attente_de_place() {
        use super::capacity_wait_request_id;
        assert_eq!(
            capacity_wait_request_id("g:etape:i1:produce", 0, 1),
            "g:etape:i1:produce-w1"
        );
        assert_eq!(
            capacity_wait_request_id("g:etape:i1:produce-w1", 1, 2),
            "g:etape:i1:produce-w2"
        );
        let long = "x".repeat(128);
        let next = capacity_wait_request_id(&long, 0, 1);
        assert!(next.len() <= 128 && next.ends_with("-w1"));
    }

    #[test]
    fn plafond_de_missions_attend_une_place_environ_quatre_heures() {
        let total: i64 = (0..MAX_VERIFIER_CAPACITY_WAITS)
            .map(verifier_capacity_wait_secs)
            .sum();
        assert_eq!(verifier_capacity_wait_secs(0), 30);
        assert_eq!(verifier_capacity_wait_secs(3), 300);
        assert!((3 * 3600..=5 * 3600).contains(&total), "{total}");
    }

    #[test]
    fn attentes_alternees_conservent_les_deux_budgets() {
        use super::start_wait_attempt;
        assert_eq!(
            start_wait_attempt("worker_unavailable", true, 8, 0),
            Some(0)
        );
        assert_eq!(start_wait_attempt("task_limit", false, 9, 1), Some(8));
        assert_eq!(
            start_wait_attempt("worker_unavailable", true, 10, 1),
            Some(1)
        );
        assert_eq!(start_wait_attempt("task_limit", false, 48, 0), None);
        assert_eq!(
            start_wait_attempt("worker_unavailable", true, 48, 0),
            Some(0)
        );
        assert_eq!(start_wait_attempt("worker_unavailable", true, 8, 8), None);
        assert_eq!(start_wait_attempt("task_limit", false, 8, 8), Some(0));
        assert_eq!(start_wait_attempt("other", false, 0, 0), None);
        assert_eq!(start_wait_attempt("task_limit", false, 56, 8), None);
    }

    #[test]
    fn worker_deconnecte_seul_motif_fait_attendre_l_etape() {
        use super::{
            MAX_WORKER_RETURN_WAITS, is_transient_worker_refusal, worker_refusal_machines,
        };
        use serde_json::json;
        // Cas réel du 11/12 : épinglage strict sur macbook-m1 pendant une coupure du tunnel.
        let m1 = json!({"status":"refused","code":"routing_candidate_unavailable","detail":{
            "reasons":[{"kind":"worker","code":"worker_unavailable","candidates":1}],
            "probe_targets":[{"machine_id":"macbook-m1","kind":"worker","code":"worker_unavailable","candidates":1}]}});
        assert!(is_transient_worker_refusal(&m1));
        assert_eq!(worker_refusal_machines(&m1), "macbook-m1");
        assert!(is_transient_worker_refusal(
            &json!({"status":"refused","code":"worker_unavailable"})
        ));
        assert!(is_transient_worker_refusal(
            &json!({"status":"refused","code":"remote_start_failed:remote_result_slot:WorkerUnavailable"})
        ));
        for kept in [
            "remote_start_failed",
            "remote_start_failed:remote_release:WorkerUnavailable",
        ] {
            assert!(!is_transient_worker_refusal(
                &json!({"status":"refused","code":kept})
            ));
        }
        // Un autre motif mêlé (compte, capacité) garde l'échec immédiat.
        let mixte = json!({"status":"refused","code":"routing_candidate_unavailable","detail":{
            "reasons":[{"kind":"worker","code":"worker_unavailable","candidates":1},
                       {"kind":"candidate","code":"capability_unavailable","candidates":2}]}});
        assert!(!is_transient_worker_refusal(&mixte));
        assert!(!is_transient_worker_refusal(
            &json!({"status":"refused","code":"routing_candidate_unavailable","detail":{}})
        ));
        assert!(!is_transient_worker_refusal(
            &json!({"status":"refused","code":"task_limit"})
        ));
        let total: i64 = (0..MAX_WORKER_RETURN_WAITS)
            .map(verifier_capacity_wait_secs)
            .sum();
        assert!((20 * 60..=40 * 60).contains(&total), "{total}");
    }

    /// inc-20261222-6f7d8336 : modèle choisi par Bridget, refusé avant tout travail.
    #[test]
    fn free_step_refused_before_work_is_rerouted_not_failed() {
        use super::*;
        let dir = std::env::temp_dir().join(format!("bg-free-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let config = DaemonConfig {
            db_path: dir.join("bridget.db"),
            socket_path: dir.join("bridget.sock"),
            ..DaemonConfig::default()
        };
        let (tx, _rx) = std::sync::mpsc::channel();
        let st = DaemonState::new(&config, tx).unwrap();
        const REFUSED: &str = "remote_start_failed:model_not_accepted:exit=1";
        let sha = "9a96924e1fc0df77d4b4f7f679a919b0f4e8c7ce";
        let mut serial = 0;
        // Rend l'état de l'étape après synchronisation d'un producteur en échec.
        // État et arrêt confirmé de la tâche ; ronde rendue ; tâches à annuler.
        let stage = std::cell::Cell::new(("failed", true));
        let refunded = std::cell::Cell::new(false);
        let cancelled = std::cell::Cell::new(0);
        let mut run = |requested: Value, converge: bool, key: &str, error: &str, worked: bool| {
            serial += 1;
            let tid = format!("tache-libre-{serial}");
            let mut task = crate::delegation::lineage_test_task(
                &tid,
                "owner",
                "inst",
                "inst",
                &format!("enfant-{serial}"),
                None,
                "failed",
                100,
            );
            task.error = Some(error.into());
            task.state = stage.get().0.into();
            task.cleanup_done = stage.get().1;
            task.mission_issued_at = worked.then_some(110);
            task.completed_at = Some(120);
            st.delegation_store.insert(&task, &tid, b"c").unwrap();
            let mut delegation = json!({
                "request_id": "", "task": "lot", "cwd": "/tmp/demo", "effort": "high",
                "expected_base_commit": sha
            });
            for (name, value) in requested.as_object().unwrap() {
                delegation[name] = value.clone();
            }
            let request: DelegateGraphRequest = serde_json::from_value(json!({
                "request_id": "g", "steps": [{"step_id": "s", "tier": "A", "delegation": delegation}]
            }))
            .unwrap();
            let mut step: NativeGraphStepRecord = serde_json::from_value(json!({
                "step_id": "s", "depends_on": [], "when": "all_succeeded",
                "pass_dependency_results": false, "state": "running", "task_id": tid,
                "started_at": 100, "delegation": effective_producer(&request.steps[0])
            }))
            .unwrap();
            step.delegation.request_id = key.into();
            step.delegation.engine = Some("antigravity".into());
            step.delegation.model = Some("gemini-4-neon-high".into());
            if converge {
                step.convergence = serde_json::from_value(json!({
                    "max_iterations": 3,
                    "verify": {"request_id": "", "task": "relire", "cwd": "/tmp/demo"}
                }))
                .unwrap();
                step.convergence_state = serde_json::from_value(json!({
                    "current_iteration": 1, "max_iterations": 3, "stop_on_stagnation": true, "phase": "producing",
                    "producer_task_id": tid, "producer_expected_round": 1,
                    "iterations": [{"iteration": 1, "producer_task_id": tid, "started_at": 100}]
                }))
                .unwrap();
                assert!(step.convergence.is_some() && step.convergence_state.is_some());
            }
            let mut graph: NativeGraphRecord = serde_json::from_value(json!({
                "graph_id": "graphe-libre", "owner": "owner", "owner_instance": "inst",
                "request_id": "g", "bridget_build_id": "b", "on_failure": "stop_dependents",
                "notify_policy": "on_graph_done_or_failure", "state": "running",
                "topological_order": ["s"], "steps": [step], "notice_sent": false,
                "created_at": 100, "updated_at": 100
            }))
            .unwrap();
            graph.canonical = serde_json::to_vec(&request).unwrap();
            graph.budget_usage.total_rounds_used = 1;
            let (changed, cancels) = sync_steps_from_tasks(&st, &mut graph, 200);
            assert!(changed || stage.get() == ("failed", false), "{error}");
            refunded.set(graph.budget_usage.total_rounds_used == 0);
            cancelled.set(cancels.len());
            graph.steps.remove(0)
        };
        for converge in [false, true] {
            for error in [REFUSED, "usage_limit"] {
                let step = run(json!({}), converge, "g:s", error, false);
                assert_eq!(step.state, "waiting_dependencies", "{converge} {error}");
                assert_eq!(step.delegation.request_id, "g:s-qfb1");
                assert!(step.delegation.engine.is_none() && step.delegation.model.is_none());
                assert!(step.delegation.tier.is_some() && step.task_id.is_none());
                assert_eq!(step.delegation.effort.as_deref(), Some("high"));
                if let Some(cs) = step.convergence_state {
                    assert_eq!(cs.phase, "waiting");
                    assert!(cs.producer_task_id.is_none() && cs.iterations.is_empty());
                }
            }
            // Deux relances au plus ; jamais après une mission remise.
            assert_eq!(
                run(json!({}), converge, "g:s-qfb2", REFUSED, false).state,
                "failed"
            );
            for error in [REFUSED, "usage_limit"] {
                let step = run(json!({}), converge, "g:s", error, true);
                assert_eq!(step.state, "failed", "{converge} {error}");
            }
            // Un choix imposé par l'agent n'est jamais remplacé.
            for imposed in [
                json!({"model": "gemini-4-neon-high"}),
                json!({"engine": "antigravity"}),
                json!({"connection_id": "antigravity-cartae"}),
            ] {
                let step = run(imposed, converge, "g:s", REFUSED, false);
                assert_eq!(step.state, "failed");
                assert_eq!(step.delegation.model.as_deref(), Some("gemini-4-neon-high"));
            }
            // Lancement coupé par un redémarrage : même choix, clé neuve, deux fois au plus.
            for error in [
                "remote_start_failed",
                "remote_start_failed:origin_proof_unavailable",
                "remote_start_failed:remote_result_slot:WorkerUnavailable",
            ] {
                let imposed = || json!({"model": "gemini-4-neon-high"});
                let step = run(imposed(), converge, "g:s", error, false);
                assert_eq!(step.state, "waiting_dependencies", "{converge} {error}");
                assert_eq!(step.delegation.request_id, "g:s-qfb1");
                assert_eq!(step.delegation.model.as_deref(), Some("gemini-4-neon-high"));
                assert!(step.task_id.is_none() && step.error.is_none());
                assert!(refunded.get() && step.start_not_before.is_some_and(|at| at > 200));
                for spent in ["g:s-qfb2", "g:s-qfb2-w4"] {
                    let step = run(imposed(), converge, spent, error, false);
                    assert_eq!(step.state, "failed", "{spent}");
                }
                // Une attente de place ne remet pas le compteur à zéro.
                let step = run(imposed(), converge, "g:s-qfb1-w3", error, false);
                assert_eq!(step.delegation.request_id, "g:s-qfb2");
                // Arrêt de l'agent d'origine non confirmé : attendre, sans relancer.
                stage.set(("failed", false));
                let step = run(imposed(), converge, "g:s", error, false);
                assert_eq!((step.state.as_str(), cancelled.get()), ("running", 0));
                stage.set(("failed", true));
                assert_eq!(run(imposed(), converge, "g:s", error, true).state, "failed");
                let named = json!({"workspace": {"strategy": "worktree", "branch": "lot-nomme"}});
                assert_eq!(run(named, converge, "g:s", error, false).state, "failed");
            }
            // Restée en file sans lancement : l'annuler et relancer.
            let lost = "remote_start_failed:remote_result_slot:WorkerUnavailable";
            stage.set(("queued", false));
            let step = run(json!({}), converge, "g:s", lost, false);
            assert_eq!(
                (step.state.as_str(), cancelled.get()),
                ("waiting_dependencies", 1)
            );
            stage.set(("failed", true));
            // L'agent distant a pu commencer, ou le refus est explicite.
            for kept in [
                "remote_start_failed:origin_proof_rejected:permissions_changed",
                "remote_start_failed:remote_release:WorkerUnavailable",
                "remote_start_failed:remote_start:StaleConnection",
            ] {
                let step = run(json!({}), converge, "g:s", kept, false);
                assert_eq!(step.state, "failed", "{kept}");
            }
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
