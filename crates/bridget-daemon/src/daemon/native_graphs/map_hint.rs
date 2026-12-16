//! Conseil en lecture seule. La consigne et les cibles restent dans le graphe.
use super::*;

fn candidate(step: &NativeGraphStepRecord) -> bool {
    step.map.is_none()
        && step.map_state.is_none()
        && step.when_outcomes.is_empty()
        && step.convergence.is_none()
        && step.convergence_state.is_none()
        && step.owned_paths.is_empty()
        && step.blackboard_reads.is_empty()
        && step.blackboard_writes.is_empty()
        && step.base_from_step.is_none()
        && step.merge_from_steps.is_empty()
        && !step.git_join_only
        && step.when == GraphStepCondition::AllSucceeded
        && step.delegation.task.len() <= 8192
}

// Une zone variable suffit pour une consigne courte. Une cible répétée à
// plusieurs endroits requiert des séquences communes dans une consigne longue.
// Borner le calcul même pour les consignes remplies de mots courts.
fn same_template(a: &str, b: &str) -> bool {
    let a: Vec<_> = a.split_whitespace().take(1025).collect();
    let b: Vec<_> = b.split_whitespace().take(1025).collect();
    let longest = a.len().max(b.len());
    if longest > 1024 || a == b {
        return false;
    }
    let left = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let right = a[left..]
        .iter()
        .rev()
        .zip(b[left..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let common = left + right;
    let one_slot = common >= 5
        && common * 5 >= longest * 3
        && [&a, &b].iter().all(|words| {
            let middle = &words[left..words.len() - right];
            !middle.is_empty()
                && middle.iter().map(|w| w.len() + 1).sum::<usize>() <= MAX_GRAPH_MAP_ITEM_BYTES + 1
        });
    one_slot || repeated_target(&a, &b)
}

fn repeated_target(a: &[&str], b: &[&str]) -> bool {
    if a.len().min(b.len()) < 24 {
        return false;
    }
    // Une occurrence ne compte qu’une fois, même dans un texte répétitif.
    let mut triples = BTreeMap::new();
    for seq in a.windows(3) {
        *triples.entry(seq).or_insert(0usize) += 1;
    }
    let mut matched = 0;
    for seq in b.windows(3) {
        if let Some(n) = triples.get_mut(seq)
            && *n > 0
        {
            *n -= 1;
            matched += 1;
        }
    }
    if matched * 100 < 85 * (a.len().max(b.len()) - 2) {
        return false;
    }
    let mut delta = BTreeMap::new();
    for &w in a {
        *delta.entry(w).or_insert(0isize) += 1;
    }
    for &w in b {
        *delta.entry(w).or_insert(0isize) -= 1;
    }
    let mut sizes = [0usize; 2];
    for (word, n) in delta {
        sizes[usize::from(n < 0)] += n.unsigned_abs() * (word.len() + 1);
    }
    sizes
        .iter()
        .all(|n| (1..=MAX_GRAPH_MAP_ITEM_BYTES + 1).contains(n))
}

fn compatible(a: &NativeGraphStepRecord, b: &NativeGraphStepRecord) -> bool {
    if a.depends_on != b.depends_on
        || a.model_tier != b.model_tier
        || a.pass_dependency_results != b.pass_dependency_results
        || !same_template(&a.delegation.task, &b.delegation.task)
    {
        return false;
    }
    // Comparaison exhaustive, y compris les futures contraintes de routage.
    let mut other = b.delegation.clone();
    other.request_id.clone_from(&a.delegation.request_id);
    other.task.clone_from(&a.delegation.task);
    other == a.delegation
}

fn step_advice(step: &NativeGraphStepRecord, count: usize) -> Value {
    advice(
        step.delegation.posture.as_ref(),
        step.delegation.workspace.as_ref(),
        count,
    )
}

fn advice(
    posture: Option<&SpawnPosture>,
    workspace: Option<&WorkspaceRequest>,
    count: usize,
) -> Value {
    let isolated = matches!(workspace, Some(WorkspaceRequest::Worktree { .. }))
        || posture == Some(&SpawnPosture::Discovery);
    let limit = if isolated { count.min(3) } else { 1 };
    json!({
        "kind": "map_candidate",
        "item_count": count,
        "max_concurrency": limit,
        "advice": format!("Pour le prochain lot, si seule la cible change, gardez la consigne commune dans delegation.task et placez les {count} cibles dans steps[0].map.items de bridget_delegate_graph avec map.max_concurrency={limit}. Conservez les contrôles requis. Ne relancez pas ce travail.")
    })
}

pub(super) fn within(graph: &NativeGraphRecord) -> Option<Value> {
    if !matches!(graph.state.as_str(), "running" | "completed")
        || graph.steps.len() < 2
        || graph.steps.len() > MAX_GRAPH_STEPS
    {
        return None;
    }
    let steps: Vec<_> = graph.steps.iter().filter(|s| candidate(s)).collect();
    for (i, &first) in steps.iter().enumerate() {
        let mut group = vec![first];
        for &next in &steps[i + 1..] {
            // Les consommateurs doivent traiter le lot entier sans distinguer
            // une cible particulière ni hériter d'une base individuelle.
            if group.iter().all(|prev| compatible(prev, next))
                && graph.steps.iter().all(|child| {
                    let uses = |s: &NativeGraphStepRecord| child.depends_on.contains(&s.step_id);
                    uses(first) == uses(next)
                        && (!uses(first)
                            || (child.when == GraphStepCondition::AllSucceeded
                                && child.base_from_step.is_none()
                                && child.merge_from_steps.contains(&first.step_id)
                                    == child.merge_from_steps.contains(&next.step_id)))
                })
            {
                group.push(next);
            }
        }
        if group.len() >= MIN_GRAPH_MAP_ITEMS {
            let mut hint = step_advice(first, group.len());
            hint["step_ids"] = json!(group.iter().map(|s| &s.step_id).collect::<Vec<_>>());
            return Some(hint);
        }
    }
    None
}

pub(super) fn across(graph: &NativeGraphRecord, others: &[NativeGraphRecord]) -> Option<Value> {
    let [step] = graph.steps.as_slice() else {
        return None;
    };
    if !candidate(step) || graph.state != "running" {
        return None;
    }
    // Ne jamais publier les identifiants des autres graphes.
    let peer = others
        .iter()
        .filter(|g| {
            g.owner == graph.owner
                && g.owner_instance == graph.owner_instance
                && g.roadmap_ref == graph.roadmap_ref
                && g.graph_id != graph.graph_id
                && g.state == "running"
                && g.communication_project == graph.communication_project
                && g.steps.len() == 1
        })
        .take(16)
        .any(|g| {
            let other = &g.steps[0];
            candidate(other) && compatible(step, other)
        });
    peer.then(|| step_advice(step, 2))
}

// Réutiliser la lecture bornée des missions actives, sans interroger le journal.
pub(super) fn standalone(
    active: &[crate::delegation::Task],
    owner: &str,
    id: &str,
) -> Option<Value> {
    let current = active
        .iter()
        .find(|t| t.task_id == id && t.owner == owner && t.state != "cancelling")?;
    let NativeDelegationRequest::Delegate {
        task,
        request_id,
        posture,
        workspace,
        ..
    } = &current.request
    else {
        return None;
    };
    if task.len() > 8192 {
        return None;
    }
    let related = active.iter().any(|peer| {
        if peer.task_id == id
            || peer.state == "cancelling"
            || peer.owner != owner
            || peer.owner_instance != current.owner_instance
            || peer.service_tier != current.service_tier
            || peer.roadmap_ref != current.roadmap_ref
        {
            return false;
        }
        let NativeDelegationRequest::Delegate { task: other, .. } = &peer.request else {
            return false;
        };
        if other.len() > 8192 || !same_template(task, other) {
            return false;
        }
        let mut normalized = peer.request.clone();
        if let NativeDelegationRequest::Delegate {
            task: text,
            request_id: key,
            ..
        } = &mut normalized
        {
            text.clone_from(task);
            key.clone_from(request_id);
        }
        normalized == current.request
    });
    related.then(|| advice(posture.as_ref(), workspace.as_ref(), 2))
}
