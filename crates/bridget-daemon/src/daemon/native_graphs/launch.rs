//! L'admission synchrone revient après la libération du poste. Pendant cet
//! intervalle le plan enregistré porte encore « launching », sans task_id.
//! Limiter la preuve transitoire au fil d'appel qui crée la tâche. Aucune
//! récupération, même avec la même clé, ne reçoit cette preuve.
use super::{DaemonState, NativeGraphRecord, map_item_new_mode, map_item_request_id};
use crate::delegation::Task;
use std::cell::RefCell;

struct Admission {
    graph_id: String,
    owner: String,
    request_id: String,
    task_id: Option<String>,
}

thread_local! {
    static ACTIVE: RefCell<Option<Admission>> = const { RefCell::new(None) };
}

pub(in super::super) fn during<T>(
    graph: &NativeGraphRecord,
    request_id: &str,
    run: impl FnOnce() -> T,
) -> T {
    struct Restore(Option<Admission>);
    impl Drop for Restore {
        fn drop(&mut self) {
            ACTIVE.replace(self.0.take());
        }
    }
    let _restore = Restore(ACTIVE.replace(Some(Admission {
        graph_id: graph.graph_id.clone(),
        owner: graph.owner.clone(),
        request_id: request_id.to_owned(),
        task_id: None,
    })));
    run()
}

// Appel uniquement après création de la réservation neuve, avant le démarrage.
pub(in super::super) fn reserved(owner: &str, request_id: &str, task_id: &str) {
    ACTIVE.with_borrow_mut(|slot| {
        if let Some(active) = slot
            && active.owner == owner
            && active.request_id == request_id
            && active.task_id.is_none()
        {
            active.task_id = Some(task_id.to_owned());
        }
    });
}

pub(super) fn graph_for(task: &Task, request_id: &str) -> Option<String> {
    if task.state != "starting" || !task.remote_prepared || task.remote_placement.is_none() {
        return None;
    }
    ACTIVE.with_borrow(|slot| {
        let active = slot.as_ref()?;
        (active.task_id.as_deref() == Some(task.task_id.as_str())
            && active.owner == task.owner
            && active.request_id == request_id)
            .then(|| active.graph_id.clone())
    })
}

pub(super) fn matches_launch(
    st: &DaemonState,
    graph: &NativeGraphRecord,
    request_id: &str,
) -> bool {
    let mut matched = false;
    for step in &graph.steps {
        let id = &graph.graph_id;
        let sid = &step.step_id;
        if step.convergence.is_some() || step.git_join_only {
            continue;
        }
        if let Some(map) = &step.map_state {
            if step.state != "running" {
                continue;
            }
            for (index, item) in map.items.iter().enumerate() {
                if item.state != "launching"
                    || item.index != index
                    || item.task_id.is_some()
                    || item.expected_round != 1
                    || item.reused_worker
                    || item.finished_at.is_some()
                    || map_item_request_id(
                        &graph.request_id,
                        sid,
                        index,
                        &map_item_new_mode(item.key_generation),
                    ) != request_id
                {
                    continue;
                }
                if matched
                    || !st
                        .graph_launching_steps
                        .contains(&format!("{id}:{sid}:map:item:{index}"))
                    || !map
                        .worker_slots
                        .iter()
                        .any(|slot| Some(slot.slot_id) == item.worker_slot && slot.busy)
                {
                    return false;
                }
                matched = true;
            }
        } else if step.state == "launching"
            && step.task_id.is_none()
            && step.delegation.request_id == request_id
        {
            if matched
                || !st
                    .graph_launching_steps
                    .contains(&format!("{id}:{sid}:start:1"))
            {
                return false;
            }
            matched = true;
        }
    }
    matched
}
