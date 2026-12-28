//! Sous le verrou de soumission, vérifier seulement les faits déjà attestés.
//! Le registre ne prouve ni le contenu Git ni la disponibilité du poste.
use super::{
    AgentRegistry, AutoDelegateV2, GraphStepCondition, ProviderPermissions, WorkspaceRequest,
    effective_producer, graph_failure_with_action, strict_producer_machine,
};
use bridget_transport::protocol::DelegateGraphStep;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

// Conserver les machines autorisées du contrôle du catalogue. Ne pas refaire
// le choix du modèle, ni sonder les postes pendant la soumission.
pub(super) type Candidates<'a> = BTreeMap<(&'a str, &'a str), BTreeSet<String>>;

pub(super) struct Source<'a> {
    pub(super) coordinator: &'a str,
    pub(super) origin: &'a str,
    pub(super) parent: &'a ProviderPermissions,
    pub(super) nested_remote: bool,
}

impl Source<'_> {
    fn validate(
        &self,
        registry: &AgentRegistry,
        request: &AutoDelegateV2,
        machines: Option<&BTreeSet<String>>,
    ) -> Result<(), String> {
        let cwd = Path::new(&request.cwd);
        crate::lifecycle::source_root(self.parent, cwd)?;
        if let Some(machine) = strict_producer_machine(request) {
            return self.validate_machine(registry, request, cwd, machine);
        }
        // Une préférence souple ne prouve pas le lieu du départ. Pour un choix
        // ouvert il faut au moins une possibilité, sans en imposer une au moteur.
        let mut first = None;
        for machine in machines.into_iter().flatten() {
            match self.validate_machine(registry, request, cwd, machine) {
                Ok(()) => return Ok(()),
                Err(code) => {
                    first.get_or_insert(code);
                }
            }
        }
        // Si le catalogue ne désigne encore aucun poste (classe dynamique),
        // le contrôle du placement reste obligatoire lors de l'admission.
        first.map_or(Ok(()), Err)
    }

    fn validate_machine(
        &self,
        registry: &AgentRegistry,
        request: &AutoDelegateV2,
        cwd: &Path,
        machine: &str,
    ) -> Result<(), String> {
        if self.origin == self.coordinator
            && (machine == self.coordinator || machine == "local")
            && !matches!(request.workspace, Some(WorkspaceRequest::CommitView {}))
        {
            return Ok(());
        }
        let requested = request.project_id.as_deref();
        match registry.select_project_mapping(machine, requested, self.origin, cwd) {
            Ok(_) => Ok(()),
            // La préparation automatique du maître peut créer une correspondance
            // pour un nouveau travail. Elle est exclue en reprise et pour une
            // mission déjà placée à distance, qui garde son transport natif.
            Err(code)
                if code == "project_mapping_unknown"
                    && requested.is_none()
                    && request.resume_task_id.is_none()
                    && !self.nested_remote =>
            {
                Ok(())
            }
            Err(code) => Err(code),
        }
    }
}

fn refusal(id: &str, field: &str, code: &str, machine: Option<&str>) -> Value {
    let next = match code {
        "cwd_outside_parent_project" => {
            "Vérifiez le dossier de l'étape et les dossiers autorisés du parent. Ne changez pas ses droits."
        }
        "machine_unknown" | "machine_disabled" => {
            "Vérifiez que le poste imposé est déclaré et actif avant de soumettre le groupe."
        }
        _ => {
            "Vérifiez la correspondance du projet entre le poste du parent et la cible, avec le dossier exact de la mission. La présence du même commit ne suffit pas. Conservez les demandes et les reçus existants."
        }
    };
    let mut result = graph_failure_with_action(
        code,
        &format!(
            "Aucun départ pour cette demande. Le projet de l'étape « {id} » n'a pas pu être confirmé."
        ),
        next,
    );
    let detail = &mut result["detail"];
    detail["stage"] = json!("graph_project_preflight");
    detail["step_id"] = json!(id);
    detail["field"] = json!(field);
    detail["started"] = json!(false);
    if let Some(machine) = machine {
        detail["machine_id"] = json!(machine);
    }
    result
}

pub(super) struct PlannedStep<'a> {
    pub(super) step: &'a DelegateGraphStep,
    pub(super) producer: AutoDelegateV2,
    pub(super) required: bool,
}

// Utiliser la même projection pour le catalogue et pour les dossiers. La
// demande enregistrée reste intacte. La machine réelle et le commit seront
// encore vérifiés lors de la remise, une fois le résultat amont disponible.
pub(super) fn prepare<'a>(
    registry: &AgentRegistry,
    coordinator: &str,
    steps: &'a [DelegateGraphStep],
    order: &[String],
) -> Result<Vec<PlannedStep<'a>>, Value> {
    let mut required = BTreeSet::new();
    let mut workers = BTreeMap::<&str, String>::new();
    let mut planned = Vec::with_capacity(steps.len());
    for id in order {
        let Some(step) = steps.iter().find(|step| &step.step_id == id) else {
            return Err(refusal(id, "delegation", "graph_invalid", None));
        };
        let mandatory = step.when == GraphStepCondition::AllSucceeded
            && step
                .depends_on
                .iter()
                .all(|dep| required.contains(dep.as_str()));
        let mut producer = effective_producer(step);
        if mandatory {
            required.insert(step.step_id.as_str());
            // Seul base_from_step transporte un commit unique. Une jonction
            // ou une simple dépendance ne prouve aucun poste pour la suite.
            if let Some(worker) = step
                .base_from_step
                .as_deref()
                .and_then(|base| workers.get(base))
            {
                let mut probe = producer.clone();
                if super::align_delegation_machine_to_producer(&mut probe, worker).is_ok() {
                    producer = probe;
                }
            }
            // Le choix final dépendra des postes disponibles à l'exécution.
            // Le niveau historique borne déjà les possibilités du catalogue.
            // Comme à l'exécution, un modèle ou un choix imposé garde priorité.
            if producer.pin.is_none() && producer.model.is_none() && producer.tier.is_none() {
                producer.tier = step.model_tier.map(|tier| tier.to_capability_class());
            }
            if !step.git_join_only
                && step.map.is_none()
                && let Some(machine) = strict_producer_machine(&producer)
                && super::super::native_delegation::routing_machine_is_remote(
                    registry,
                    coordinator,
                    machine,
                )
            {
                workers.insert(step.step_id.as_str(), machine.to_owned());
            }
        }
        planned.push(PlannedStep {
            step,
            producer,
            required: mandatory,
        });
    }
    Ok(planned)
}

#[cfg(test)]
pub(super) fn check(
    registry: &AgentRegistry,
    source: &Source<'_>,
    steps: &[DelegateGraphStep],
    order: &[String],
    candidates: &Candidates<'_>,
) -> Result<(), Value> {
    let plan = prepare(registry, source.coordinator, steps, order)?;
    check_prepared(registry, source, &plan, candidates)
}

pub(super) fn check_prepared(
    registry: &AgentRegistry,
    source: &Source<'_>,
    planned: &[PlannedStep<'_>],
    candidates: &Candidates<'_>,
) -> Result<(), Value> {
    for entry in planned.iter().filter(|entry| entry.required) {
        let step = entry.step;
        let id = &step.step_id;
        let producer = &entry.producer;
        let joined = step
            .convergence
            .as_ref()
            .filter(|_| step.git_join_only)
            .and_then(|c| {
                super::joined_verifier_probe(
                    registry,
                    source.coordinator,
                    Some(source.origin),
                    producer,
                    &c.verify,
                )
            });
        let aligned = step
            .convergence
            .as_ref()
            .filter(|_| !step.git_join_only)
            .and_then(|c| {
                super::verify_request_on_producer_machine(
                    registry,
                    source.coordinator,
                    producer,
                    &c.verify,
                )
            });
        let verifier = step.convergence.as_ref().map(|c| {
            (
                "convergence.verify",
                joined
                    .as_ref()
                    .or_else(|| aligned.as_ref().map(|(_, probe)| probe))
                    .unwrap_or(&c.verify),
            )
        });
        for (field, request) in std::iter::once(("delegation", producer)).chain(verifier) {
            if let Err(code) =
                source.validate(registry, request, candidates.get(&(id.as_str(), field)))
            {
                return Err(refusal(id, field, &code, strict_producer_machine(request)));
            }
        }
    }
    Ok(())
}
