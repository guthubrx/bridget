//! Même façade native pour les agents T3, CLI et MCP externes.
use crate::communication::client::{
    ClientError, daemon_supports_wait, registered_connection, registered_connection_until,
    unexpected_response,
};
use crate::mcp_identity::ResolvedIdentity;
use bridget_transport::protocol::{
    AutoDelegateV2, AutoDelegateWorkload, ChildRequestDecision, DEFAULT_CONVERGENCE_ITERATIONS,
    DEFAULT_ESCALATION_CANDIDATES, DEFAULT_ESCALATION_EXTRA_ITERATIONS, DEFAULT_GATE_TIMEOUT_SECS,
    DEFAULT_GRAPH_MAP_CONCURRENCY, DelegateGraphRequest, DelegateGraphStep, FallbackTarget,
    GraphBudget, GraphConvergenceEscalation, GraphConvergenceLoop, GraphDeterministicGate,
    GraphFailurePolicy, GraphMapSpec, GraphModelTier, GraphNotifyPolicy, GraphSpecialistHandoff,
    GraphStepCondition, MAX_CONVERGENCE_ITERATIONS, MAX_ESCALATION_CANDIDATES,
    MAX_ESCALATION_CANDIDATES_WITHOUT_GATE, MAX_ESCALATION_EXTRA_ITERATIONS, MAX_GATE_TIMEOUT_SECS,
    MAX_GRAPH_BUDGET_DURATION_SECS, MAX_GRAPH_BUDGET_FRONTIER_ROUNDS, MAX_GRAPH_BUDGET_ROUNDS,
    MAX_GRAPH_MAP_CONCURRENCY, MAX_GRAPH_MAP_ITEM_BYTES, MAX_GRAPH_MAP_ITEMS,
    MAX_TOTAL_CONVERGENCE_ITERATIONS, MIN_CONVERGENCE_ITERATIONS, MIN_ESCALATION_EXTRA_ITERATIONS,
    MIN_GATE_TIMEOUT_SECS, MIN_GRAPH_BUDGET_DURATION_SECS, MIN_GRAPH_MAP_ITEMS,
    NativeDelegationRequest, SpawnPosture, WorkspaceRequest,
};
use bridget_transport::{DaemonToWrapper, WrapperToDaemon};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::time::{Duration, Instant};

/// Même schéma fermé pour les deux admissions ; aucune valeur JSON dans le refus.
fn parse_workspace(value: &Value) -> Result<WorkspaceRequest, ClientError> {
    // Certains modèles transmettent l'objet sous forme de texte JSON : le
    // décoder une fois, puis appliquer exactement la même validation fermée.
    let decoded = value
        .as_str()
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .filter(Value::is_object);
    let value = decoded.as_ref().unwrap_or(value);
    if value.get("strategy").and_then(Value::as_str) == Some("commit_view")
        && !crate::workspace_git::COMMIT_VIEW_LAUNCH_ENABLED
    {
        return Err(ClientError::InvalidParams("La lecture de commit est en préparation sur ce client. Cet appel n'a pas été envoyé. Conserver toute clé ou tâche connue ; ne pas changer de mode pour forcer le passage. Faire qualifier et charger le parcours de vue et son retour compatible par le responsable Bridget. Les autres travaux autorisés suivent leur propre état.".into()));
    }
    serde_json::from_value(value.clone()).map_err(|_| {
        ClientError::InvalidParams(
            "Corrigez la forme fermée de workspace : shared ou worktree, et commit_view lorsque le parcours de vue est chargé. En commit_view, seul strategy est accepté ; expected_base_commit et posture=discovery appartiennent à bridget_auto_delegate. En shared, seul strategy est accepté ; retirez base_ref, branch et tout autre champ. En worktree, seuls strategy, base_ref et branch sont acceptés ; base_ref et branch sont des chaînes si présents, jamais null. Le SHA source complet se place dans expected_base_commit pour l’admission automatique. Ce refus local concerne cet appel : il n’a pas été envoyé au serveur. Il ne prouve pas l’absence d’une demande antérieure de même request_id. Attendez la fin des appels concurrents et vérifiez tout reçu ou tâche déjà connu avant de corriger les paramètres ; un reçu existant conserve son canon. Ne créez aucun remplacement d’issue inconnue. Les autres travaux autorisés suivent leur propre état. Si le client chargé ne décrit pas ces règles, demandez sa reconnexion complète ; une simple reprise de tour peut garder l’ancien programme.".into(),
        )
    })
}

/// Pré-validation locale stricte de `brief` avant connexion au daemon,
/// afin qu'une faute de nom de champ ne consomme jamais la `request_id`.
fn parse_brief(value: &Value) -> Result<Value, ClientError> {
    let decoded = value
        .as_str()
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .filter(Value::is_object);
    let candidate = decoded.as_ref().unwrap_or(value);
    crate::handoff::validate_and_render(candidate).map_err(|error| {
        ClientError::InvalidParams(format!(
            "Corrigez brief ({error}). Champs autorisés dans brief : objective et summary (obligatoires, chaînes non vides) ; results, decisions, questions, next_step, references et limitations (facultatifs). Dans references, chaque objet exige kind et label ; kind=file exige aussi host et path absolu. Refus local avant connexion : cet appel n'a pas été envoyé au serveur et la request_id n'a pas été consommée par cet appel. Vérifiez tout reçu ou tâche déjà connu avant de corriger les paramètres ; ne créez aucun remplacement d'issue inconnue. Les autres travaux autorisés suivent leur propre état."
        ))
    })?;
    Ok(candidate.clone())
}

pub(crate) const WAIT_TIMEOUT_DEFAULT_SECS: u64 = 600;
pub(crate) const WAIT_TIMEOUT_MAX_SECS: u64 = 3600;

fn pre_dispatch_reference(args: &Value) -> String {
    args.get("task_id")
        .and_then(Value::as_str)
        .map(|id| format!("task_id={id}"))
        .or_else(|| {
            args.get("request_id")
                .and_then(Value::as_str)
                .map(|id| format!("request_id={id}"))
        })
        .or_else(|| {
            parse_task_ids(args)
                .ok()
                .filter(|ids| {
                    ids.iter().all(|id| {
                        id.len() <= 128
                            && id
                                .bytes()
                                .all(|byte| byte.is_ascii_alphanumeric() || b"-_:.".contains(&byte))
                    })
                })
                .map(|ids| format!("task_ids={}", json!(ids)))
        })
        .unwrap_or_else(|| "les identifiants des tâches de cet appel".into())
}

fn extract_wait_timeout_from_message(msg: &WrapperToDaemon) -> Option<u64> {
    match msg {
        WrapperToDaemon::NativeDelegation {
            request: NativeDelegationRequest::Wait { wait_timeout, .. },
        }
        | WrapperToDaemon::NativeDelegationT3 {
            request: NativeDelegationRequest::Wait { wait_timeout, .. },
            ..
        } => Some(wait_timeout.unwrap_or(WAIT_TIMEOUT_DEFAULT_SECS)),
        _ => None,
    }
}

fn with_remaining_wait_timeout(msg: &WrapperToDaemon, remaining_secs: u64) -> WrapperToDaemon {
    let mut cloned = msg.clone();
    match &mut cloned {
        WrapperToDaemon::NativeDelegation {
            request: NativeDelegationRequest::Wait { wait_timeout, .. },
        }
        | WrapperToDaemon::NativeDelegationT3 {
            request: NativeDelegationRequest::Wait { wait_timeout, .. },
            ..
        } => {
            *wait_timeout = Some(remaining_secs.max(1));
        }
        _ => {}
    }
    cloned
}

fn is_resumable_wait_disruption(response: &Result<DaemonToWrapper, ClientError>) -> bool {
    match response {
        Err(ClientError::Technical {
            code: "daemon_unreachable" | "outcome_unknown",
            ..
        }) => true,
        Ok(DaemonToWrapper::NativeDelegationResult { result }) => {
            result["status"] == "refused"
                && result["code"] == "permission_attestation_unavailable"
                && matches!(
                    result["detail"]["cause"].as_str(),
                    Some(
                        "origin_binding_unavailable"
                            | "origin_worker_unavailable"
                            | "origin_proof_unavailable"
                            | "origin_proof_busy"
                            | "session_rebinding"
                    )
                )
        }
        _ => false,
    }
}

pub(crate) fn format_auxiliary_identity_unproven(
    raw_message: &str,
    stage: Option<&str>,
    reference: Option<&str>,
) -> String {
    let cause = raw_message
        .strip_prefix("auxiliary_identity_unproven : ")
        .map(str::trim);
    let stage_suffix = stage
        .map(|value| format!(" ; étape : {value}"))
        .unwrap_or_default();
    let reference = reference.unwrap_or("les identifiants de cet appel");
    match cause {
        Some("primary_absent" | "primary_not_live") => format!(
            "Attendez quelques secondes la reconnexion du lien Bridget principal de cette session (par exemple juste après un redémarrage du daemon), puis réessayez cet appel s'il est en lecture seule ; pour une opération mutante, vérifiez d'abord son état durable avec {reference} avant tout nouvel essai, sans créer de mission de remplacement. Cause constatée : {raw_message} (le lien principal de cette session n'est pas enregistré ou n'est plus actif auprès du daemon{stage_suffix}). La commande de cet appel n'a pas été transmise. Ce refus concerne uniquement cette connexion et cette session, et ne prouve pas un arrêt global. Les autres travaux autorisés peuvent continuer selon leur propre état. Si le refus persiste après reconnexion, conservez le code auxiliary_identity_unproven, cette cause et {reference}, puis signalez l'incident au responsable Bridget ; demandez à l'utilisateur de relancer ou rattacher la session uniquement si le responsable ne peut pas rétablir le lien dans son périmètre."
        ),
        Some(
            detail
            @ ("credential_mismatch" | "instance_mismatch" | "connection_already_registered"),
        ) => {
            let explanation = match detail {
                "credential_mismatch" => {
                    "la preuve locale ne correspond plus au lien principal actif de cette session"
                }
                "instance_mismatch" => {
                    "le lien principal actif appartient à une autre incarnation ou instance"
                }
                "connection_already_registered" => {
                    "cette connexion auxiliaire est déjà enregistrée"
                }
                _ => unreachable!("cause d'identité auxiliaire vérifiée"),
            };
            format!(
                "Juste après un redémarrage ou une mise à jour de Bridget, le lien principal se réenregistre avec une nouvelle preuve : attendez environ 20 secondes puis rejouez strictement le même appel avec {reference}, car la commande n'a pas été transmise. Hors de ce cas, ne réessayez pas aveuglément : conservez {reference} et vérifiez l'état durable de la tâche avant toute nouvelle action, sans créer de mission de remplacement. Cause constatée : {raw_message} ({explanation}{stage_suffix}). La commande de cet appel n'a pas été transmise. Ce refus concerne uniquement cette connexion et cette session, pas un arrêt global. Les autres travaux autorisés peuvent continuer selon leur propre état. Si le refus persiste après ce délai, demandez à l'utilisateur de relancer la session ou de rétablir son rattachement natif ; si le défaut persiste sur une session neuve, transmettez le code auxiliary_identity_unproven, cette cause et {reference} au responsable Bridget."
            )
        }
        _ => format!(
            "Ne réessayez pas aveuglément avant de vérifier le rattachement Bridget de cette session : conservez {reference} et vérifiez l'état durable avant toute opération mutante, sans créer de mission de remplacement. Cause précise inconnue au-delà du refus renvoyé ({raw_message}{stage_suffix}) : vérification manquante sur l'état du lien principal et du fichier de preuve local de cette session. La commande de cet appel n'a pas été transmise. Ce refus concerne uniquement cette connexion et cette session, pas un arrêt global. Les autres travaux autorisés peuvent continuer selon leur propre état. Transmettez le code auxiliary_identity_unproven, ce message et {reference} au responsable Bridget ; demandez à l'utilisateur de relancer ou rattacher la session si le responsable ne peut pas rétablir la preuve."
        ),
    }
}

/// Avant toute commande métier, une panne de liaison ne tranche pas le sort des appels antérieurs.
pub(crate) fn pre_dispatch_failure(error: ClientError, stage: &str, args: &Value) -> ClientError {
    match error {
        ClientError::Technical {
            code: "daemon_unreachable",
            message,
        } if message.starts_with(crate::communication::client::LOCAL_CONNECT_REFUSED) => {
            let reference = if args.get("id").is_some() {
                "l’identifiant et la date d’émission d’origine (id, issued_at)".to_owned()
            } else if args.get("task_id").is_some()
                || args.get("request_id").is_some()
                || args.get("task_ids").is_some()
            {
                pre_dispatch_reference(args)
            } else {
                "la référence de cet appel".to_owned()
            };
            ClientError::Technical {
                code: "daemon_unreachable",
                message: format!(
                    "Vérifiez la liaison depuis ce poste avec bridget_status. La commande de cet appel n'a pas été transmise. Conservez {reference} et tout reçu antérieur. Après reconnexion, vérifiez le journal et les reçus avant toute reprise à clé identique. Un journal vide ne suffit pas. En cas de doute, ne renvoyez rien. {message} Étape : {stage}. La cause du refus local reste à vérifier sur le relais. Les travaux indépendants peuvent continuer selon leur état. Si le refus persiste, signalez au responsable Bridget le poste et l’heure du refus."
                ),
            }
        }
        ClientError::Technical { code, message }
            if matches!(code, "daemon_unreachable" | "outcome_unknown") =>
        {
            let reference = pre_dispatch_reference(args);
            ClientError::Technical {
                code,
                message: format!(
                    "{message} Étape : {stage}. La commande de cet appel n'a pas été transmise. Conservez {reference} et tout reçu antérieur. Vérifiez le lien natif depuis cette machine avant de reprendre exactement cet appel ; si la lecture reste indisponible, le responsable Bridget doit mesurer cette liaison. La cause précise du retard reste inconnue. Ce refus concerne cet appel ; les autres travaux autorisés suivent leur propre état."
                ),
            }
        }
        ClientError::Technical {
            code: "auxiliary_identity_unproven",
            message,
        } => {
            let reference = pre_dispatch_reference(args);
            ClientError::Technical {
                code: "auxiliary_identity_unproven",
                message: format_auxiliary_identity_unproven(
                    &message,
                    Some(stage),
                    Some(&reference),
                ),
            }
        }
        other => other,
    }
}

pub(crate) fn parse_wait_timeout(
    args: &serde_json::Map<String, Value>,
) -> Result<u64, ClientError> {
    let seconds = match args.get("wait_timeout") {
        None => WAIT_TIMEOUT_DEFAULT_SECS,
        Some(Value::Number(value)) if value.is_u64() => value.as_u64().expect("entier positif"),
        Some(Value::Number(value)) if value.is_i64() => 0,
        _ => {
            return Err(ClientError::InvalidParams(
                "wait_timeout doit être un entier".into(),
            ));
        }
    };
    if !(1..=WAIT_TIMEOUT_MAX_SECS).contains(&seconds) {
        return Err(ClientError::Technical {
            code: "native_delegation_refused",
            message: "wait_timeout_out_of_range".into(),
        });
    }
    Ok(seconds)
}

/// Marge de retour côté serveur MCP pour éviter qu'un appel exactement calé sur le délai
/// RPC du client (ex. 60 s, 120 s ou 180 s) ne soit interrompu avant le retour JSON du daemon.
/// Les attentes courtes (< 60 s) restent exactes ; entre 60 s et 119 s, marge de 5 s ;
/// à partir de 120 s, marge de 10 s (ex. 180 s -> 170 s).
pub(crate) fn effective_mcp_wait_timeout(requested_secs: u64) -> u64 {
    if requested_secs >= 120 {
        requested_secs.saturating_sub(10)
    } else if requested_secs >= 60 {
        requested_secs.saturating_sub(5)
    } else {
        requested_secs
    }
}

/// O(k), k <= 16 : la liste ne porte aucune autorité de parent.
fn parse_task_ids(args: &Value) -> Result<Vec<String>, ClientError> {
    let ids = args
        .get("task_ids")
        .and_then(Value::as_array)
        .filter(|ids| (1..=16).contains(&ids.len()))
        .ok_or_else(|| {
            ClientError::InvalidParams("task_ids doit contenir 1 à 16 chaînes distinctes".into())
        })?;
    let mut seen = HashSet::with_capacity(ids.len());
    ids.iter()
        .map(|id| {
            let id = id.as_str().filter(|id| !id.is_empty()).ok_or_else(|| {
                ClientError::InvalidParams("task_ids doit contenir des chaînes non vides".into())
            })?;
            if !seen.insert(id) {
                return Err(ClientError::InvalidParams(
                    "task_ids contient un doublon".into(),
                ));
            }
            Ok(id.to_string())
        })
        .collect()
}

/// Note facultative de bridget_task_ack : absente, ou bon/moyen/mauvais avec raison courte.
fn parse_task_quality(
    args: &serde_json::Map<String, Value>,
) -> Result<(Option<String>, Option<String>), ClientError> {
    let text = |key: &str| match args.get(key) {
        None => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(ClientError::InvalidParams(format!(
            "{key} doit être une chaîne"
        ))),
    };
    let (quality, reason) = (text("quality")?, text("quality_reason")?);
    crate::delegation::validate_task_quality(quality.as_deref(), reason.as_deref())
        .map_err(|message| ClientError::InvalidParams(message.into()))?;
    Ok((quality, reason))
}

const AUTO_DELEGATE_ALLOWED_FIELDS: &[&str] = &[
    "request_id",
    "quota_fallback_authorized",
    "resume_on_limit",
    "machine_id",
    "project_id",
    "engine",
    "connection_id",
    "model",
    "effort",
    "service_tier",
    "workload",
    "expected_base_commit",
    "task",
    "cwd",
    "posture",
    "reply_timeout",
    "workspace",
    "child_requests",
    "keep_alive_secs",
    "brief",
    "urgent",
    "deliverable",
    "roadmap_ref",
    "tier",
    "tier_reason",
    "pin",
];

const TIER_S_REASON_MIN_CHARS: usize = 12;
const TIER_S_REASON_MAX_CHARS: usize = 240;

fn parse_tier_reason_opt(raw: Option<&Value>, prefix: &str) -> Result<Option<String>, ClientError> {
    let Some(val) = raw else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let s = val.as_str().ok_or_else(|| {
        ClientError::InvalidParams(format!(
            "{prefix} doit etre une chaine non vide ({TIER_S_REASON_MIN_CHARS} a {TIER_S_REASON_MAX_CHARS} caracteres)."
        ))
    })?;
    let trimmed = s.trim();
    let count = trimmed.chars().count();
    if !(TIER_S_REASON_MIN_CHARS..=TIER_S_REASON_MAX_CHARS).contains(&count)
        || trimmed.chars().any(bridget_core::is_disallowed_control)
    {
        return Err(ClientError::InvalidParams(format!(
            "{prefix} doit contenir entre {TIER_S_REASON_MIN_CHARS} et {TIER_S_REASON_MAX_CHARS} caracteres sans caractere de controle."
        )));
    }
    Ok(Some(trimmed.to_string()))
}

fn enforce_tier_s_justification(
    is_tier_s: bool,
    tier_reason: Option<&str>,
    pin_reason: Option<&str>,
    prefix: &str,
    task: &mut String,
) -> Result<(), ClientError> {
    if !is_tier_s {
        return Ok(());
    }
    let effective = tier_reason.or_else(|| {
        pin_reason
            .map(str::trim)
            .filter(|r| r.chars().count() >= TIER_S_REASON_MIN_CHARS)
    });
    let Some(reason) = effective else {
        return Err(ClientError::InvalidParams(format!(
            "{prefix} : la classe S (modeles les plus couteux) exige une justification explicite dans tier_reason ({TIER_S_REASON_MIN_CHARS} a {TIER_S_REASON_MAX_CHARS} caracteres expliquant pourquoi la classe A ne suffit pas : algorithme/architecture critique, bug complexe ou reprise apres echec de A). Par defaut, utilisez tier=\"A\" (ou \"B\" pour taches simples/verificateurs) et laissez convergence.escalation monter en S uniquement en cas de blocage."
        )));
    };
    let marker = format!("[Justification classe S : {reason}]\n\n");
    if !task.starts_with("[Justification classe S : ") && task.len() + marker.len() <= 65_536 {
        task.insert_str(0, &marker);
    }
    Ok(())
}

/// Familles de modèles de classe S (les plus coûteux), comme le repli du cockpit.
fn is_class_s_model(model: &str) -> bool {
    let lower = model.to_ascii_lowercase();
    ["opus", "fable", "astra"]
        .iter()
        .any(|family| lower.contains(family))
}

/// Un modèle de classe S imposé doit être confirmé : la classe A reste le défaut.
/// Sans confirmation, l'appel est refusé avant envoi et l'agent choisit : classe A,
/// ou confirmation par pin {model, reason}. Une confirmation est accordée et tracée.
fn enforce_class_s_model_confirmation(
    model: Option<&str>,
    pin: Option<&bridget_transport::protocol::DelegationPin>,
    tier_s_justified: bool,
    prefix: &str,
    task: &mut String,
) -> Result<(), ClientError> {
    let imposed = model.map(str::trim).filter(|m| !m.is_empty()).or_else(|| {
        pin.and_then(|p| p.model.as_deref())
            .map(str::trim)
            .filter(|m| !m.is_empty())
    });
    let Some(imposed) = imposed else {
        return Ok(());
    };
    // Le maître décide de la classe Gemini à partir de ses réglages. Pour
    // Néon, garder le marqueur historique si un pin l'avait déjà confirmé :
    // la consigne fait partie de l'enveloppe des demandes conservées.
    let legacy_neon = imposed.to_ascii_lowercase().contains("neon");
    if (!is_class_s_model(imposed) && !legacy_neon) || tier_s_justified {
        return Ok(());
    }
    let confirmation = pin
        .filter(|p| p.model.as_deref().is_some_and(|m| m.trim() == imposed))
        .map(|p| p.reason.trim())
        .filter(|reason| !reason.is_empty());
    if legacy_neon && confirmation.is_none() {
        return Ok(());
    }
    let Some(reason) = confirmation else {
        return Err(ClientError::InvalidParams(format!(
            "{prefix} : le modèle {imposed} est de classe S, la plus coûteuse en quota. Par défaut, Bridget travaille en classe A. Choisissez : 1) retirer model (et engine s'il n'est pas indispensable) et indiquer tier=\"A\", pour que Bridget choisisse un modèle de classe A ; 2) confirmer le besoin de classe S avec pin: {{\"model\": \"{imposed}\", \"reason\": \"...\"}}, où reason décrit en une phrase, propre à cette mission, ce que la classe A ne sait pas faire ici. La confirmation est accordée. {GRAPH_LOCAL_REFUSAL_FOOTER}"
        )));
    };
    let marker = format!("[Justification modèle classe S : {reason}]\n\n");
    if !task.contains("[Justification modèle classe S : ") && task.len() + marker.len() <= 65_536 {
        task.insert_str(0, &marker);
    }
    Ok(())
}

fn parse_mission_context(
    args: &Value,
) -> Result<Option<bridget_transport::protocol::MissionContext>, ClientError> {
    match args.get("context") {
        None => Ok(None),
        Some(Value::String(value)) if value == "neutral" => {
            Ok(Some(bridget_transport::protocol::MissionContext::Neutral))
        }
        _ => Err(ClientError::InvalidParams(
            "context accepte seulement \"neutral\" ; omettre ce champ pour une mission ordinaire."
                .into(),
        )),
    }
}

fn enforce_machine_pin_justification(
    machine_id: Option<&str>,
    pin: Option<&bridget_transport::protocol::DelegationPin>,
    prefix: &str,
    task: &mut String,
) -> Result<(), ClientError> {
    let imposed_machine = machine_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            pin.and_then(|p| p.machine_id.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    let Some(machine) = imposed_machine else {
        return Ok(());
    };
    let effective_reason = pin
        .map(|p| p.reason.trim())
        .filter(|r| r.chars().count() >= TIER_S_REASON_MIN_CHARS);
    let Some(reason) = effective_reason else {
        return Err(ClientError::InvalidParams(format!(
            "{prefix} : imposer machine_id='{machine}' exige une justification explicite dans pin.reason ({TIER_S_REASON_MIN_CHARS} a {TIER_S_REASON_MAX_CHARS} caracteres expliquant la contrainte materielle reelle, ex. Chrome GPU ou outil local absent ailleurs). Par defaut, omettez machine_id et utilisez tier=\"A\"|\"B\"|\"C\" pour laisser Bridget choisir la machine en ligne ayant le plus de marge de quota (ex. cartae, macbook-m1) et traduire le depot via son mapping. Pour une contrainte reelle, utilisez pin={{\"machine_id\":\"{machine}\",\"reason\":\"...\",\"strict\":true}} (ou strict=false pour une preference souple)."
        )));
    };
    let marker = format!("[Justification machine ({machine}) : {reason}]\n\n");
    if !task.starts_with("[Justification machine (") && task.len() + marker.len() <= 65_536 {
        task.insert_str(0, &marker);
    }
    Ok(())
}

fn parse_capability_class_field(
    raw: &Value,
    prefix: &str,
) -> Result<bridget_transport::protocol::CapabilityClass, ClientError> {
    let s = raw.as_str().ok_or_else(|| {
        ClientError::InvalidParams(format!(
            "{prefix} doit etre une chaine parmi 'S', 'A', 'B', 'C' (ou alias 'frontier', 'standard', 'light')."
        ))
    })?;
    bridget_transport::protocol::CapabilityClass::parse(s).ok_or_else(|| {
        ClientError::InvalidParams(format!(
            "{prefix} invalide ('{s}') : attendu 'S', 'A', 'B', 'C' (ou alias 'frontier', 'standard', 'light')."
        ))
    })
}

fn parse_delegation_pin(
    raw: &Value,
    prefix: &str,
) -> Result<bridget_transport::protocol::DelegationPin, ClientError> {
    let decoded = raw
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .filter(Value::is_object);
    let val = decoded.as_ref().unwrap_or(raw);
    let obj = val.as_object().ok_or_else(|| {
        ClientError::InvalidParams(format!(
            "{prefix} doit etre un objet {{\"model\"?, \"engine\"?, \"machine_id\"?, \"reason\", \"strict\"?}}."
        ))
    })?;
    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "model" | "engine" | "machine_id" | "reason" | "strict"
        ) {
            return Err(ClientError::InvalidParams(format!(
                "{prefix} : champ inconnu '{key}' (acceptes : model, engine, machine_id, reason, strict)."
            )));
        }
    }
    let opt_str = |k: &str| -> Result<Option<String>, ClientError> {
        match obj.get(k) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) if !s.trim().is_empty() => Ok(Some(s.trim().to_string())),
            _ => Err(ClientError::InvalidParams(format!(
                "{prefix}.{k} doit etre une chaine non vide."
            ))),
        }
    };
    let reason = obj
        .get("reason")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            ClientError::InvalidParams(format!(
                "{prefix}.reason est obligatoire (1..=240 caracteres expliquant pourquoi ce modele/serveur est epingle)."
            ))
        })?
        .to_string();
    let strict = match obj.get("strict") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "{prefix}.strict doit etre un booleen."
            )));
        }
    };
    let pin = bridget_transport::protocol::DelegationPin {
        model: opt_str("model")?,
        engine: opt_str("engine")?,
        machine_id: opt_str("machine_id")?,
        reason,
        strict,
    };
    pin.validate()
        .map_err(|e| ClientError::InvalidParams(format!("{prefix} : {e}")))?;
    Ok(pin)
}

fn parse_graph_pre_verify(
    raw: &Value,
    idx: usize,
) -> Result<bridget_transport::protocol::GraphPreVerifySpec, ClientError> {
    let decoded = raw
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .filter(Value::is_object);
    let val = decoded.as_ref().unwrap_or(raw);
    let obj = val.as_object().ok_or_else(|| {
        ClientError::InvalidParams(format!(
            "steps[{idx}].convergence.pre_verify doit etre un objet {{\"tier\"?, \"reply_timeout_secs\"?, \"different_provider\"?}}."
        ))
    })?;
    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "tier" | "reply_timeout_secs" | "different_provider"
        ) {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}].convergence.pre_verify : champ inconnu '{key}'."
            )));
        }
    }
    let tier = match obj.get("tier") {
        None | Some(Value::Null) => bridget_transport::protocol::CapabilityClass::B,
        Some(v) => {
            parse_capability_class_field(v, &format!("steps[{idx}].convergence.pre_verify.tier"))?
        }
    };
    if tier == bridget_transport::protocol::CapabilityClass::S {
        return Err(ClientError::InvalidParams(format!(
            "steps[{idx}].convergence.pre_verify : le pre-verificateur rapide n'accepte pas la classe S ; utilisez tier=\"B\" (defaut) ou \"C\"."
        )));
    }
    let reply_timeout_secs = match obj.get("reply_timeout_secs") {
        None | Some(Value::Null) => 180,
        Some(Value::Number(n)) if n.as_u64().is_some_and(|v| (30..=600).contains(&v)) => {
            n.as_u64().unwrap()
        }
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}].convergence.pre_verify.reply_timeout_secs doit etre un entier entre 30 et 600 secondes (defaut 180)."
            )));
        }
    };
    let different_provider = match obj.get("different_provider") {
        None | Some(Value::Null) => true,
        Some(Value::Bool(b)) => *b,
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}].convergence.pre_verify.different_provider doit etre un booleen."
            )));
        }
    };
    Ok(bridget_transport::protocol::GraphPreVerifySpec {
        tier,
        reply_timeout_secs,
        different_provider,
    })
}

fn parse_graph_land_policy(
    raw: &Value,
) -> Result<bridget_transport::protocol::GraphLandPolicy, ClientError> {
    let decoded = raw
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .filter(Value::is_object);
    let val = decoded.as_ref().unwrap_or(raw);
    let obj = val.as_object().ok_or_else(|| {
        ClientError::InvalidParams(
            "on_approve_land doit etre un objet {\"enabled\"?, \"target_branch\"?, \"run_gate_on_batch\"?}.".into(),
        )
    })?;
    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "enabled" | "target_branch" | "run_gate_on_batch"
        ) {
            return Err(ClientError::InvalidParams(format!(
                "on_approve_land : champ inconnu '{key}'."
            )));
        }
    }
    let enabled = match obj.get("enabled") {
        None | Some(Value::Null) => true,
        Some(Value::Bool(b)) => *b,
        _ => {
            return Err(ClientError::InvalidParams(
                "on_approve_land.enabled doit etre un booleen.".into(),
            ));
        }
    };
    let target_branch = match obj.get("target_branch") {
        None | Some(Value::Null) => "main".into(),
        Some(Value::String(s))
            if !s.trim().is_empty()
                && s.len() <= 128
                && !s.contains("..")
                && !s.starts_with('-')
                && !s.chars().any(|c| c.is_whitespace() || c.is_control()) =>
        {
            s.trim().to_string()
        }
        _ => {
            return Err(ClientError::InvalidParams(
                "on_approve_land.target_branch invalide (nom de branche Git 1..=128 car.).".into(),
            ));
        }
    };
    let run_gate_on_batch = match obj.get("run_gate_on_batch") {
        None | Some(Value::Null) => true,
        Some(Value::Bool(b)) => *b,
        _ => {
            return Err(ClientError::InvalidParams(
                "on_approve_land.run_gate_on_batch doit etre un booleen.".into(),
            ));
        }
    };
    Ok(bridget_transport::protocol::GraphLandPolicy {
        enabled,
        target_branch,
        run_gate_on_batch,
    })
}

fn parse_roadmap_ref(
    raw: &Value,
    prefix: &str,
) -> Result<bridget_transport::protocol::RoadmapRef, ClientError> {
    let decoded = raw
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .filter(Value::is_object);
    let val = decoded.as_ref().unwrap_or(raw);
    let obj = val.as_object().ok_or_else(|| {
        ClientError::InvalidParams(format!(
            "{prefix} doit etre un objet {{\"project_id\",\"item_id\",\"url\"?}}."
        ))
    })?;
    for key in obj.keys() {
        if !matches!(key.as_str(), "project_id" | "item_id" | "url") {
            return Err(ClientError::InvalidParams(format!(
                "{prefix} : champ inconnu '{key}' (acceptes : project_id, item_id, url)."
            )));
        }
    }
    let project_id = obj
        .get("project_id")
        .and_then(Value::as_str)
        .ok_or_else(|| ClientError::InvalidParams(format!("{prefix}.project_id requis.")))?
        .to_string();
    let item_id = obj
        .get("item_id")
        .and_then(Value::as_str)
        .ok_or_else(|| ClientError::InvalidParams(format!("{prefix}.item_id requis.")))?
        .to_string();
    let url = match obj.get("url") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "{prefix}.url doit etre une chaine."
            )));
        }
    };
    let rref = bridget_transport::protocol::RoadmapRef {
        project_id,
        item_id,
        url,
    };
    rref.validate()
        .map_err(|msg| ClientError::InvalidParams(format!("{prefix} : {msg}")))?;
    Ok(rref)
}

const GRAPH_LOCAL_REFUSAL_FOOTER: &str = "Refus local avant connexion : cet appel n'a pas été envoyé au serveur et la request_id n'a pas été consommée par cet appel. Corrigez la charge puis relancez ; les autres travaux autorisés suivent leur propre état.";
const GRAPH_MINIMAL_EXAMPLE: &str = "Exemple minimal : {\"request_id\":\"g-1\",\"steps\":[{\"step_id\":\"impl\",\"delegation\":{\"task\":\"...\",\"cwd\":\"/chemin\"},\"convergence\":{\"verify\":{\"task\":\"...\",\"cwd\":\"/chemin\",\"posture\":\"discovery\",\"workspace\":{\"strategy\":\"commit_view\"}},\"gate\":{\"argv\":[\"cargo\",\"test\"],\"timeout_secs\":120},\"max_iterations\":3,\"stop_on_stagnation\":true}}],\"on_complete_handoff\":{\"role_id\":\"...\"}}.";

fn parse_auto_delegate_object(
    raw: &Value,
    prefix: &str,
    default_request_id: String,
) -> Result<AutoDelegateV2, ClientError> {
    let decoded = raw
        .as_str()
        .and_then(|txt| serde_json::from_str::<Value>(txt).ok())
        .filter(Value::is_object);
    let val = decoded.as_ref().unwrap_or(raw);
    let obj = val.as_object().ok_or_else(|| {
        ClientError::InvalidParams(format!(
            "{prefix} doit être un objet au format bridget_auto_delegate. {GRAPH_MINIMAL_EXAMPLE} {GRAPH_LOCAL_REFUSAL_FOOTER}"
        ))
    })?;
    if obj.contains_key("agent_type") {
        return Err(ClientError::InvalidParams(format!(
            "{prefix} : agent_type est interdit ; utiliser engine / connection_id. {GRAPH_LOCAL_REFUSAL_FOOTER}"
        )));
    }
    if obj.contains_key("service_tier") && !crate::provider_catalogue::MODEL_OPTIONS_LAUNCH_ENABLED
    {
        return Err(ClientError::InvalidParams(format!(
            "{prefix}.service_tier : le choix d'un niveau de service n'est pas encore activé. {GRAPH_LOCAL_REFUSAL_FOOTER}"
        )));
    }
    if let Some(unknown) = obj
        .keys()
        .find(|key| !AUTO_DELEGATE_ALLOWED_FIELDS.contains(&key.as_str()))
    {
        return Err(ClientError::InvalidParams(format!(
            "{prefix} : champ inconnu '{unknown}'. Champs acceptés : {}. {GRAPH_LOCAL_REFUSAL_FOOTER}",
            AUTO_DELEGATE_ALLOWED_FIELDS.join(", ")
        )));
    }
    let del_str = |key: &str| -> Result<String, ClientError> {
        obj.get(key)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .ok_or_else(|| {
                ClientError::InvalidParams(format!(
                    "{prefix}.{key} doit être une chaîne non vide. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                ))
            })
    };
    let req_id = match obj.get("request_id") {
        None => default_request_id,
        Some(_) => del_str("request_id")?,
    };
    let expected_base_commit = match obj.get("expected_base_commit") {
        None => None,
        Some(_) => {
            let value = del_str("expected_base_commit")?;
            if value.len() != 40 || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(ClientError::InvalidParams(format!(
                    "{prefix}.expected_base_commit exige un SHA Git complet (40 hex). {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
            Some(value)
        }
    };
    let task = del_str("task")?;
    if task.len() > 65_536 {
        return Err(ClientError::InvalidParams(format!(
            "{prefix}.task dépasse 65536 octets. {GRAPH_LOCAL_REFUSAL_FOOTER}"
        )));
    }
    let cwd = del_str("cwd")?;
    let posture = match obj.get("posture") {
        None => None,
        Some(Value::String(v)) if v == "discovery" => Some(SpawnPosture::Discovery),
        Some(Value::String(v)) if v == "development" => Some(SpawnPosture::Development),
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "{prefix}.posture invalide (discovery | development). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    let workspace = obj
        .get("workspace")
        .map(parse_workspace)
        .transpose()
        .map_err(|error| match error {
            ClientError::InvalidParams(message) => {
                ClientError::InvalidParams(format!("{prefix}.workspace : {message}"))
            }
            other => other,
        })?;
    // Le vérificateur d'une convergence hérite de la tête produite quand il omet
    // expected_base_commit (native_graphs) : seul posture=discovery reste exigé.
    let inherits_head = prefix.ends_with(".convergence.verify");
    if crate::workspace_git::COMMIT_VIEW_LAUNCH_ENABLED
        && matches!(workspace, Some(WorkspaceRequest::CommitView {}))
        && ((expected_base_commit.is_none() && !inherits_head)
            || posture != Some(SpawnPosture::Discovery))
    {
        return Err(ClientError::InvalidParams(format!(
            "{prefix} : strategy=commit_view exige posture=discovery et expected_base_commit (SHA complet 40 hex). {GRAPH_LOCAL_REFUSAL_FOOTER}"
        )));
    }
    let parsed_tier = match obj.get("tier") {
        None | Some(Value::Null) => None,
        Some(v) => Some(parse_capability_class_field(v, &format!("{prefix}.tier"))?),
    };
    let parsed_pin = match obj.get("pin") {
        None | Some(Value::Null) => None,
        Some(v) => Some(parse_delegation_pin(v, &format!("{prefix}.pin"))?),
    };
    let parsed_tier_reason =
        parse_tier_reason_opt(obj.get("tier_reason"), &format!("{prefix}.tier_reason"))?;
    let mut built = AutoDelegateV2 {
        desktop_work: None,
        context: None,
        quota_fallback_authorized: obj
            .get("quota_fallback_authorized")
            .map(|v| {
                v.as_bool().ok_or_else(|| {
                    ClientError::InvalidParams(format!(
                        "{prefix}.quota_fallback_authorized doit être un booléen. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                    ))
                })
            })
            .transpose()?,
        resume_on_limit: obj
            .get("resume_on_limit")
            .map(|v| {
                v.as_bool().ok_or_else(|| {
                    ClientError::InvalidParams(format!(
                        "{prefix}.resume_on_limit doit être un booléen. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                    ))
                })
            })
            .transpose()?,
        service_tier: obj
            .get("service_tier")
            .map(|_| del_str("service_tier"))
            .transpose()?,
        request_id: req_id,
        machine_id: obj
            .get("machine_id")
            .map(|_| del_str("machine_id"))
            .transpose()?,
        project_id: obj
            .get("project_id")
            .map(|_| del_str("project_id"))
            .transpose()?,
        engine: obj.get("engine").map(|_| del_str("engine")).transpose()?,
        connection_id: obj
            .get("connection_id")
            .map(|_| del_str("connection_id"))
            .transpose()?,
        agent_type: None,
        model: obj.get("model").map(|_| del_str("model")).transpose()?,
        effort: obj.get("effort").map(|_| del_str("effort")).transpose()?,
        workload: match obj.get("workload") {
            None => AutoDelegateWorkload::General,
            Some(Value::String(v)) if v == "general" => AutoDelegateWorkload::General,
            Some(Value::String(v)) if v == "compilation" => AutoDelegateWorkload::Compilation,
            _ => {
                return Err(ClientError::InvalidParams(format!(
                    "{prefix}.workload invalide (general | compilation). {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
        },
        expected_base_commit,
        task,
        cwd,
        posture,
        reply_timeout: match obj.get("reply_timeout") {
            None => None,
            Some(Value::Number(v)) if v.is_u64() => v.as_u64(),
            _ => {
                return Err(ClientError::InvalidParams(format!(
                    "{prefix}.reply_timeout doit être un entier positif. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
        },
        workspace,
        resume_task_id: None,
        keep_alive_secs: match obj.get("keep_alive_secs") {
            None => None,
            Some(Value::Number(v)) if v.is_u64() => v.as_u64(),
            _ => {
                return Err(ClientError::InvalidParams(format!(
                    "{prefix}.keep_alive_secs doit être un entier positif. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
        },
        brief: obj
            .get("brief")
            .map(parse_brief)
            .transpose()
            .map_err(|error| match error {
                ClientError::InvalidParams(message) => {
                    ClientError::InvalidParams(format!("{prefix}.brief : {message}"))
                }
                other => other,
            })?,
        child_requests: match obj.get("child_requests") {
            None => None,
            Some(Value::String(m)) if matches!(m.as_str(), "deny" | "forward") => Some(m.clone()),
            _ => {
                return Err(ClientError::InvalidParams(format!(
                    "{prefix}.child_requests invalide (deny | forward). {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
        },
        urgent: match obj.get("urgent") {
            None => None,
            Some(Value::Bool(b)) => Some(*b),
            _ => {
                return Err(ClientError::InvalidParams(format!(
                    "{prefix}.urgent doit être un booléen. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
        },
        deliverable: obj
            .get("deliverable")
            .map(|_| del_str("deliverable"))
            .transpose()?,
        roadmap_ref: match obj.get("roadmap_ref") {
            None | Some(Value::Null) => None,
            Some(v) => Some(parse_roadmap_ref(v, &format!("{prefix}.roadmap_ref"))?),
        },
        tier: parsed_tier,
        pin: parsed_pin,
    };
    enforce_tier_s_justification(
        built.tier == Some(bridget_transport::protocol::CapabilityClass::S),
        parsed_tier_reason.as_deref(),
        built.pin.as_ref().map(|p| p.reason.as_str()),
        prefix,
        &mut built.task,
    )?;
    // Note : pour une etape de graphe, la justification pin peut aussi etre portee par steps[i].pin
    // (verifie juste apres dans parse_graph_step). Pour tout autre contexte (ex. verify), controle ici.
    if !prefix.ends_with(".delegation") {
        enforce_class_s_model_confirmation(
            built.model.as_deref(),
            built.pin.as_ref(),
            built.tier == Some(bridget_transport::protocol::CapabilityClass::S),
            prefix,
            &mut built.task,
        )?;
        enforce_machine_pin_justification(
            built.machine_id.as_deref(),
            built.pin.as_ref(),
            prefix,
            &mut built.task,
        )?;
    }
    Ok(built)
}

fn parse_convergence_gate(raw: &Value, idx: usize) -> Result<GraphDeterministicGate, ClientError> {
    let decoded = raw
        .as_str()
        .and_then(|txt| serde_json::from_str::<Value>(txt).ok())
        .filter(Value::is_object);
    let val = decoded.as_ref().unwrap_or(raw);
    let obj = val.as_object().ok_or_else(|| {
        ClientError::InvalidParams(format!(
            "steps[{idx}].convergence.gate doit être un objet {{argv, timeout_secs?}}. {GRAPH_LOCAL_REFUSAL_FOOTER}"
        ))
    })?;
    for k in obj.keys() {
        if !matches!(k.as_str(), "argv" | "timeout_secs") {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}].convergence.gate : champ inconnu '{k}'. Champs acceptés : argv, timeout_secs. {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    }
    let argv = obj
        .get("argv")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            ClientError::InvalidParams(format!(
                "steps[{idx}].convergence.gate.argv est requis (tableau de chaînes sans shell). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            ))
        })?
        .iter()
        .map(|v| {
            v.as_str().map(str::to_string).ok_or_else(|| {
                ClientError::InvalidParams(format!(
                    "steps[{idx}].convergence.gate.argv ne doit contenir que des chaînes. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                ))
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    let timeout_secs = match obj.get("timeout_secs") {
        None => DEFAULT_GATE_TIMEOUT_SECS,
        Some(Value::Number(n))
            if n.as_u64()
                .is_some_and(|v| (MIN_GATE_TIMEOUT_SECS..=MAX_GATE_TIMEOUT_SECS).contains(&v)) =>
        {
            n.as_u64().unwrap()
        }
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}].convergence.gate.timeout_secs doit être un entier entre {MIN_GATE_TIMEOUT_SECS} et {MAX_GATE_TIMEOUT_SECS} (défaut {DEFAULT_GATE_TIMEOUT_SECS}). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    let gate = GraphDeterministicGate { argv, timeout_secs };
    crate::deterministic_gate::validate_gate_spec(&gate).map_err(|msg| {
        ClientError::InvalidParams(format!(
            "steps[{idx}].convergence.gate invalide : {msg} {GRAPH_LOCAL_REFUSAL_FOOTER}"
        ))
    })?;
    Ok(gate)
}

fn parse_convergence_escalation(
    raw: &Value,
    idx: usize,
    base_max_iterations: u8,
    stop_on_stagnation: bool,
    has_gate: bool,
) -> Result<GraphConvergenceEscalation, ClientError> {
    let decoded = raw
        .as_str()
        .and_then(|txt| serde_json::from_str::<Value>(txt).ok())
        .filter(Value::is_object);
    let val = decoded.as_ref().unwrap_or(raw);
    let obj = val.as_object().ok_or_else(|| {
        ClientError::InvalidParams(format!(
            "steps[{idx}].convergence.escalation doit être un objet {{engine?, model?, effort?, machine_id?, extra_iterations?, on_stagnation?, on_max_iterations?, candidates?}}. {GRAPH_LOCAL_REFUSAL_FOOTER}"
        ))
    })?;
    for k in obj.keys() {
        if !matches!(
            k.as_str(),
            "engine"
                | "model"
                | "effort"
                | "machine_id"
                | "extra_iterations"
                | "on_stagnation"
                | "on_max_iterations"
                | "candidates"
        ) {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}].convergence.escalation : champ inconnu '{k}'. {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    }
    let opt_str = |key: &str| -> Result<Option<String>, ClientError> {
        match obj.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) if !s.trim().is_empty() && s.len() <= 256 => {
                Ok(Some(s.trim().to_string()))
            }
            _ => Err(ClientError::InvalidParams(format!(
                "steps[{idx}].convergence.escalation.{key} doit être une chaîne non vide (<= 256). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            ))),
        }
    };
    let engine = opt_str("engine")?;
    let model = opt_str("model")?;
    let effort = opt_str("effort")?;
    let machine_id = opt_str("machine_id")?;
    let candidates = match obj.get("candidates") {
        None => DEFAULT_ESCALATION_CANDIDATES,
        Some(Value::Number(n))
            if n.as_u64()
                .is_some_and(|v| (1..=u64::from(MAX_ESCALATION_CANDIDATES)).contains(&v)) =>
        {
            n.as_u64().unwrap() as u8
        }
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}].convergence.escalation.candidates doit être un entier entre 1 et {MAX_ESCALATION_CANDIDATES} (défaut {DEFAULT_ESCALATION_CANDIDATES}). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    if !has_gate && candidates > MAX_ESCALATION_CANDIDATES_WITHOUT_GATE {
        return Err(ClientError::InvalidParams(format!(
            "steps[{idx}].convergence.escalation.candidates={candidates} exige convergence.gate (plafonné à {MAX_ESCALATION_CANDIDATES_WITHOUT_GATE} sans porte déterministe). {GRAPH_LOCAL_REFUSAL_FOOTER}"
        )));
    }
    if engine.is_none()
        && model.is_none()
        && effort.is_none()
        && machine_id.is_none()
        && candidates <= 1
    {
        return Err(ClientError::InvalidParams(format!(
            "steps[{idx}].convergence.escalation exige au moins une surcharge (engine, model, effort, machine_id ou candidates >= 2 ; candidates=1 seul ne suffit pas, ex. {{\"candidates\":2,\"extra_iterations\":1}} ou {{\"effort\":\"xhigh\",\"extra_iterations\":1}}). {GRAPH_LOCAL_REFUSAL_FOOTER}"
        )));
    }
    let extra_iterations = match obj.get("extra_iterations") {
        None => DEFAULT_ESCALATION_EXTRA_ITERATIONS,
        Some(Value::Number(n))
            if n.as_u64().is_some_and(|v| {
                (MIN_ESCALATION_EXTRA_ITERATIONS as u64..=MAX_ESCALATION_EXTRA_ITERATIONS as u64)
                    .contains(&v)
            }) =>
        {
            n.as_u64().unwrap() as u8
        }
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}].convergence.escalation.extra_iterations doit être un entier entre {MIN_ESCALATION_EXTRA_ITERATIONS} et {MAX_ESCALATION_EXTRA_ITERATIONS}. {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    if base_max_iterations.saturating_add(extra_iterations) > MAX_TOTAL_CONVERGENCE_ITERATIONS {
        return Err(ClientError::InvalidParams(format!(
            "steps[{idx}].convergence : max_iterations ({base_max_iterations}) + escalation.extra_iterations ({extra_iterations}) dépasse {MAX_TOTAL_CONVERGENCE_ITERATIONS}. {GRAPH_LOCAL_REFUSAL_FOOTER}"
        )));
    }
    let on_stagnation = match obj.get("on_stagnation") {
        None => true,
        Some(Value::Bool(b)) => *b,
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}].convergence.escalation.on_stagnation doit être un booléen. {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    let on_max_iterations = match obj.get("on_max_iterations") {
        None => true,
        Some(Value::Bool(b)) => *b,
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}].convergence.escalation.on_max_iterations doit être un booléen. {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    if !on_stagnation && !on_max_iterations {
        return Err(ClientError::InvalidParams(format!(
            "steps[{idx}].convergence.escalation exige au moins un déclencheur (on_stagnation ou on_max_iterations). {GRAPH_LOCAL_REFUSAL_FOOTER}"
        )));
    }
    if !stop_on_stagnation && on_stagnation {
        return Err(ClientError::InvalidParams(format!(
            "steps[{idx}].convergence.escalation.on_stagnation=true est incompatible avec stop_on_stagnation=false. {GRAPH_LOCAL_REFUSAL_FOOTER}"
        )));
    }
    Ok(GraphConvergenceEscalation {
        engine,
        model,
        effort,
        machine_id,
        extra_iterations,
        on_stagnation,
        on_max_iterations,
        candidates,
    })
}

fn parse_convergence_loop(
    raw: &Value,
    idx: usize,
    graph_request_id: &str,
    step_id: &str,
) -> Result<GraphConvergenceLoop, ClientError> {
    let decoded = raw
        .as_str()
        .and_then(|txt| serde_json::from_str::<Value>(txt).ok())
        .filter(Value::is_object);
    let val = decoded.as_ref().unwrap_or(raw);
    let obj = val.as_object().ok_or_else(|| {
        ClientError::InvalidParams(format!(
            "steps[{idx}].convergence doit être un objet {{verify, max_iterations?, stop_on_stagnation?, gate?, escalation?, different_provider?}}. {GRAPH_MINIMAL_EXAMPLE} {GRAPH_LOCAL_REFUSAL_FOOTER}"
        ))
    })?;
    for k in obj.keys() {
        if !matches!(
            k.as_str(),
            "verify"
                | "max_iterations"
                | "stop_on_stagnation"
                | "gate"
                | "pre_verify"
                | "escalation"
                | "different_provider"
        ) {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}].convergence : champ inconnu '{k}'. Champs acceptés : verify, max_iterations (2..=5), stop_on_stagnation, gate, pre_verify, escalation, different_provider. {GRAPH_MINIMAL_EXAMPLE} {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    }
    let max_iterations = match obj.get("max_iterations") {
        None => DEFAULT_CONVERGENCE_ITERATIONS,
        Some(Value::Number(n))
            if n.as_u64().is_some_and(|v| {
                (MIN_CONVERGENCE_ITERATIONS as u64..=MAX_CONVERGENCE_ITERATIONS as u64).contains(&v)
            }) =>
        {
            n.as_u64().unwrap() as u8
        }
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}].convergence.max_iterations doit être un entier entre {MIN_CONVERGENCE_ITERATIONS} et {MAX_CONVERGENCE_ITERATIONS} (défaut {DEFAULT_CONVERGENCE_ITERATIONS}). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    let stop_on_stagnation = match obj.get("stop_on_stagnation") {
        None => true,
        Some(Value::Bool(b)) => *b,
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}].convergence.stop_on_stagnation doit être un booléen. {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    let different_provider = match obj.get("different_provider") {
        None => false,
        Some(Value::Bool(b)) => *b,
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}].convergence.different_provider doit être un booléen. {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    let gate = match obj.get("gate") {
        None | Some(Value::Null) => None,
        Some(raw_gate) => Some(parse_convergence_gate(raw_gate, idx)?),
    };
    let escalation = match obj.get("escalation") {
        None | Some(Value::Null) => None,
        Some(raw_esc) => Some(parse_convergence_escalation(
            raw_esc,
            idx,
            max_iterations,
            stop_on_stagnation,
            gate.is_some(),
        )?),
    };
    let pre_verify = match obj.get("pre_verify") {
        None | Some(Value::Null) => None,
        Some(raw_pv) => Some(parse_graph_pre_verify(raw_pv, idx)?),
    };
    let raw_verify = obj.get("verify").ok_or_else(|| {
        ClientError::InvalidParams(format!(
            "steps[{idx}].convergence.verify est requis (objet au format bridget_auto_delegate). {GRAPH_MINIMAL_EXAMPLE} {GRAPH_LOCAL_REFUSAL_FOOTER}"
        ))
    })?;
    let verify = parse_auto_delegate_object(
        raw_verify,
        &format!("steps[{idx}].convergence.verify"),
        format!("{graph_request_id}:{step_id}:i1:verify"),
    )?;
    Ok(GraphConvergenceLoop {
        verify,
        max_iterations,
        stop_on_stagnation,
        gate,
        pre_verify,
        escalation,
        different_provider,
    })
}

fn validate_dag_topology_locally(steps: &[DelegateGraphStep]) -> Result<(), ClientError> {
    let mut seen: HashSet<&str> = HashSet::with_capacity(steps.len());
    for step in steps {
        if !seen.insert(step.step_id.as_str()) {
            return Err(ClientError::InvalidParams(format!(
                "step_id dupliqué '{}' dans steps. Chaque étape doit porter un step_id unique. {GRAPH_LOCAL_REFUSAL_FOOTER}",
                step.step_id
            )));
        }
    }
    let mut indegree: HashMap<&str, usize> =
        steps.iter().map(|s| (s.step_id.as_str(), 0usize)).collect();
    let mut children: HashMap<&str, Vec<&str>> = HashMap::with_capacity(steps.len());
    for step in steps {
        let mut dep_seen: HashSet<&str> = HashSet::new();
        for dep in &step.depends_on {
            if dep == &step.step_id {
                return Err(ClientError::InvalidParams(format!(
                    "Cycle détecté : l'étape '{}' dépend d'elle-même. Le DAG global doit rester acyclique ; utilisez steps[i].convergence pour une boucle bornée producteur<->vérificateur. {GRAPH_LOCAL_REFUSAL_FOOTER}",
                    step.step_id
                )));
            }
            if !seen.contains(dep.as_str()) {
                return Err(ClientError::InvalidParams(format!(
                    "Dépendance inconnue '{dep}' sur l'étape '{}'. {GRAPH_LOCAL_REFUSAL_FOOTER}",
                    step.step_id
                )));
            }
            if dep_seen.insert(dep.as_str()) {
                children
                    .entry(dep.as_str())
                    .or_default()
                    .push(step.step_id.as_str());
                *indegree.get_mut(step.step_id.as_str()).unwrap() += 1;
            }
        }
    }
    let mut queue: VecDeque<&str> = steps
        .iter()
        .filter(|s| indegree[s.step_id.as_str()] == 0)
        .map(|s| s.step_id.as_str())
        .collect();
    let mut visited = 0usize;
    while let Some(node) = queue.pop_front() {
        visited += 1;
        if let Some(nexts) = children.get(node) {
            for &next in nexts {
                let deg = indegree.get_mut(next).unwrap();
                *deg -= 1;
                if *deg == 0 {
                    queue.push_back(next);
                }
            }
        }
    }
    if visited != steps.len() {
        return Err(ClientError::InvalidParams(format!(
            "Cycle détecté dans depends_on : le graphe global doit être acyclique (DAG). Pour un cycle borné producteur<->vérificateur, déclarez steps[i].convergence sur l'étape concernée. {GRAPH_MINIMAL_EXAMPLE} {GRAPH_LOCAL_REFUSAL_FOOTER}"
        )));
    }
    Ok(())
}

fn parse_graph_budget(raw: &Value) -> Result<GraphBudget, ClientError> {
    let obj = raw.as_object().ok_or_else(|| {
        ClientError::InvalidParams(format!(
            "budget doit être un objet JSON. {GRAPH_LOCAL_REFUSAL_FOOTER}"
        ))
    })?;
    for k in obj.keys() {
        if !matches!(
            k.as_str(),
            "max_total_rounds" | "max_frontier_rounds" | "max_duration_secs"
        ) {
            return Err(ClientError::InvalidParams(format!(
                "budget : champ inconnu '{k}' (autorisés : max_total_rounds, max_frontier_rounds, max_duration_secs). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    }
    let max_total_rounds = match obj.get("max_total_rounds") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let n = v.as_u64().ok_or_else(|| {
                ClientError::InvalidParams(format!(
                    "budget.max_total_rounds doit être un entier entre 1 et {MAX_GRAPH_BUDGET_ROUNDS}. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                ))
            })?;
            if !(1..=u64::from(MAX_GRAPH_BUDGET_ROUNDS)).contains(&n) {
                return Err(ClientError::InvalidParams(format!(
                    "budget.max_total_rounds doit être compris entre 1 et {MAX_GRAPH_BUDGET_ROUNDS}. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
            Some(n as u32)
        }
    };
    let max_frontier_rounds = match obj.get("max_frontier_rounds") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let n = v.as_u64().ok_or_else(|| {
                ClientError::InvalidParams(format!(
                    "budget.max_frontier_rounds doit être un entier entre 0 et {MAX_GRAPH_BUDGET_FRONTIER_ROUNDS}. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                ))
            })?;
            if n > u64::from(MAX_GRAPH_BUDGET_FRONTIER_ROUNDS) {
                return Err(ClientError::InvalidParams(format!(
                    "budget.max_frontier_rounds doit être compris entre 0 et {MAX_GRAPH_BUDGET_FRONTIER_ROUNDS}. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
            Some(n as u32)
        }
    };
    let max_duration_secs = match obj.get("max_duration_secs") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let n = v.as_u64().ok_or_else(|| {
                ClientError::InvalidParams(format!(
                    "budget.max_duration_secs doit être un entier entre {MIN_GRAPH_BUDGET_DURATION_SECS} et {MAX_GRAPH_BUDGET_DURATION_SECS}. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                ))
            })?;
            if !(MIN_GRAPH_BUDGET_DURATION_SECS..=MAX_GRAPH_BUDGET_DURATION_SECS).contains(&n) {
                return Err(ClientError::InvalidParams(format!(
                    "budget.max_duration_secs doit être compris entre {MIN_GRAPH_BUDGET_DURATION_SECS} et {MAX_GRAPH_BUDGET_DURATION_SECS}. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
            Some(n)
        }
    };
    if let (Some(total), Some(frontier)) = (max_total_rounds, max_frontier_rounds)
        && frontier > total
    {
        return Err(ClientError::InvalidParams(format!(
            "budget.max_frontier_rounds ({frontier}) ne peut pas dépasser budget.max_total_rounds ({total}). {GRAPH_LOCAL_REFUSAL_FOOTER}"
        )));
    }
    Ok(GraphBudget {
        max_total_rounds,
        max_frontier_rounds,
        max_duration_secs,
    })
}

fn parse_blackboard_key_list(
    raw: Option<&Value>,
    field: &str,
    max_items: usize,
) -> Result<Vec<String>, ClientError> {
    let Some(val) = raw else {
        return Ok(Vec::new());
    };
    if val.is_null() {
        return Ok(Vec::new());
    }
    let arr = val.as_array().ok_or_else(|| {
        ClientError::InvalidParams(format!(
            "{field} doit être un tableau de clés (max {max_items}). {GRAPH_LOCAL_REFUSAL_FOOTER}"
        ))
    })?;
    if arr.len() > max_items {
        return Err(ClientError::InvalidParams(format!(
            "{field} accepte au plus {max_items} clés. {GRAPH_LOCAL_REFUSAL_FOOTER}"
        )));
    }
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let key = item.as_str().map(str::trim).unwrap_or("");
        if key.is_empty()
            || key.len() > 64
            || !key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        {
            return Err(ClientError::InvalidParams(format!(
                "{field} : clé invalide '{key}' (1..=64 caractères [A-Za-z0-9_.-]). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
        if !out.iter().any(|k| k == key) {
            out.push(key.to_string());
        }
    }
    Ok(out)
}

fn parse_graph_map(raw: &Value, idx: usize) -> Result<GraphMapSpec, ClientError> {
    let decoded = raw
        .as_str()
        .and_then(|txt| serde_json::from_str::<Value>(txt).ok())
        .filter(Value::is_object);
    let val = decoded.as_ref().unwrap_or(raw);
    let obj = val.as_object().ok_or_else(|| {
        ClientError::InvalidParams(format!(
            "steps[{idx}].map doit être un objet {{items, max_concurrency?, reuse_workers?, fail_fast?}}. {GRAPH_LOCAL_REFUSAL_FOOTER}"
        ))
    })?;
    for k in obj.keys() {
        if !matches!(
            k.as_str(),
            "items" | "max_concurrency" | "reuse_workers" | "fail_fast"
        ) {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}].map : champ inconnu '{k}' (autorisés : items, max_concurrency, reuse_workers, fail_fast). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    }
    let raw_items = obj
        .get("items")
        .and_then(Value::as_array)
        .filter(|arr| (MIN_GRAPH_MAP_ITEMS..=MAX_GRAPH_MAP_ITEMS).contains(&arr.len()))
        .ok_or_else(|| {
            ClientError::InvalidParams(format!(
                "steps[{idx}].map.items doit contenir entre {MIN_GRAPH_MAP_ITEMS} et {MAX_GRAPH_MAP_ITEMS} chaînes non vides. {GRAPH_LOCAL_REFUSAL_FOOTER}"
            ))
        })?;
    let mut items = Vec::with_capacity(raw_items.len());
    for (item_idx, raw_item) in raw_items.iter().enumerate() {
        let txt = raw_item
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.len() <= MAX_GRAPH_MAP_ITEM_BYTES)
            .ok_or_else(|| {
                ClientError::InvalidParams(format!(
                    "steps[{idx}].map.items[{item_idx}] doit être une chaîne non vide (<= {MAX_GRAPH_MAP_ITEM_BYTES} octets). {GRAPH_LOCAL_REFUSAL_FOOTER}"
                ))
            })?;
        items.push(txt.to_string());
    }
    let max_concurrency = match obj.get("max_concurrency") {
        None => DEFAULT_GRAPH_MAP_CONCURRENCY,
        Some(Value::Number(n))
            if n.as_u64()
                .is_some_and(|v| (1..=u64::from(MAX_GRAPH_MAP_CONCURRENCY)).contains(&v)) =>
        {
            n.as_u64().unwrap() as u8
        }
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}].map.max_concurrency doit être un entier entre 1 et {MAX_GRAPH_MAP_CONCURRENCY} (défaut {DEFAULT_GRAPH_MAP_CONCURRENCY}). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    let reuse_workers = match obj.get("reuse_workers") {
        None => true,
        Some(Value::Bool(b)) => *b,
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}].map.reuse_workers doit être un booléen. {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    let fail_fast = match obj.get("fail_fast") {
        None => false,
        Some(Value::Bool(b)) => *b,
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}].map.fail_fast doit être un booléen. {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    Ok(GraphMapSpec {
        items,
        max_concurrency,
        reuse_workers,
        fail_fast,
    })
}

/// Parse la charge MCP de `bridget_delegate_graph` (1 à 16 étapes DAG + convergence bornée optionnelle).
/// Machine exigée par une étape : pin strict (étape ou délégation) ou machine_id imposé.
fn required_machine(step: &DelegateGraphStep) -> Option<String> {
    let strict = |pin: &Option<bridget_transport::protocol::DelegationPin>| {
        pin.as_ref()
            .filter(|p| p.strict)
            .and_then(|p| p.machine_id.clone())
    };
    strict(&step.pin)
        .or_else(|| strict(&step.delegation.pin))
        .or_else(|| step.delegation.machine_id.clone())
        .filter(|m| !m.trim().is_empty())
}

/// Une étape qui part du commit d'une autre (base_from_step) et exige une machine entraîne
/// son étape de base sur cette même machine : le commit est produit là où il sera lu.
/// Deux machines exigées incompatibles sont refusées dès l'admission.
fn co_locate_base_steps(steps: &mut [DelegateGraphStep]) -> Result<(), ClientError> {
    for idx in 0..steps.len() {
        let (Some(parent_id), Some(machine)) = (
            steps[idx].base_from_step.clone(),
            required_machine(&steps[idx]),
        ) else {
            continue;
        };
        let Some(parent) = steps.iter().position(|s| s.step_id == parent_id) else {
            continue;
        };
        let child_id = steps[idx].step_id.clone();
        let parent_machine = required_machine(&steps[parent]).or_else(|| {
            steps[parent]
                .pin
                .as_ref()
                .and_then(|p| p.machine_id.clone())
                .or_else(|| {
                    steps[parent]
                        .delegation
                        .pin
                        .as_ref()
                        .and_then(|p| p.machine_id.clone())
                })
        });
        match parent_machine {
            Some(existing) if existing != machine => {
                return Err(ClientError::InvalidParams(format!(
                    "steps[{idx}] ('{child_id}') exige la machine '{machine}' et part du commit de l'étape '{parent_id}', placée sur '{existing}'. Ce commit n'existerait pas sur '{machine}'. Placez les deux étapes sur la même machine, ou retirez base_from_step. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
            Some(_) => {}
            None => {
                steps[parent].pin = Some(bridget_transport::protocol::DelegationPin {
                    model: steps[parent].pin.as_ref().and_then(|p| p.model.clone()),
                    engine: steps[parent].pin.as_ref().and_then(|p| p.engine.clone()),
                    machine_id: Some(machine.clone()),
                    reason: format!(
                        "Bridget : même machine que l'étape '{child_id}', qui part de ce commit (base_from_step)"
                    ),
                    strict: true,
                });
            }
        }
    }
    Ok(())
}

fn parse_delegate_graph(args: &Value) -> Result<DelegateGraphRequest, ClientError> {
    let request_id = args
        .get("request_id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty() && s.len() <= 128)
        .ok_or_else(|| {
            ClientError::InvalidParams(format!(
                "request_id doit être une chaîne non vide (1 à 128 caractères). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            ))
        })?
        .to_string();
    let title = match args.get("title") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.trim().is_empty() && s.len() <= 256 => Some(s.clone()),
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "title invalide (1..=256 caractères). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    let on_failure = match args.get("on_failure") {
        None => GraphFailurePolicy::StopDependents,
        Some(Value::String(s)) if s == "stop_dependents" => GraphFailurePolicy::StopDependents,
        Some(Value::String(s)) if s == "cancel_graph" => GraphFailurePolicy::CancelGraph,
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "on_failure invalide (stop_dependents | cancel_graph). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    let notify_policy = match args.get("notify_policy") {
        None => GraphNotifyPolicy::OnGraphDoneOrFailure,
        Some(Value::String(s)) if s == "on_graph_done_or_failure" => {
            GraphNotifyPolicy::OnGraphDoneOrFailure
        }
        Some(Value::String(s)) if s == "each_step" => GraphNotifyPolicy::EachStep,
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "notify_policy invalide (on_graph_done_or_failure | each_step). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    let budget = match args.get("budget") {
        None | Some(Value::Null) => None,
        Some(raw_budget) => Some(parse_graph_budget(raw_budget)?),
    };
    let on_complete_handoff = match args.get("on_complete_handoff") {
        None | Some(Value::Null) => None,
        Some(raw_handoff) => Some(parse_graph_specialist_handoff(raw_handoff)?),
    };
    let roadmap_ref = match args.get("roadmap_ref") {
        None | Some(Value::Null) => None,
        Some(raw_ref) => Some(parse_roadmap_ref(raw_ref, "roadmap_ref")?),
    };
    let on_approve_land = match args.get("on_approve_land") {
        None | Some(Value::Null) => None,
        Some(raw_land) => Some(parse_graph_land_policy(raw_land)?),
    };
    let raw_steps = args
        .get("steps")
        .and_then(Value::as_array)
        .filter(|arr| (1..=256).contains(&arr.len()))
        .ok_or_else(|| {
            ClientError::InvalidParams(format!(
                "steps doit être un tableau de 1 à 256 étapes. {GRAPH_MINIMAL_EXAMPLE} {GRAPH_LOCAL_REFUSAL_FOOTER}"
            ))
        })?;

    let mut steps = Vec::with_capacity(raw_steps.len());
    for (idx, item) in raw_steps.iter().enumerate() {
        let step_obj = item.as_object().ok_or_else(|| {
            ClientError::InvalidParams(format!(
                "steps[{idx}] doit être un objet. {GRAPH_MINIMAL_EXAMPLE} {GRAPH_LOCAL_REFUSAL_FOOTER}"
            ))
        })?;
        for k in step_obj.keys() {
            if !matches!(
                k.as_str(),
                "step_id"
                    | "depends_on"
                    | "base_from_step"
                    | "pass_dependency_results"
                    | "when"
                    | "when_outcomes"
                    | "model_tier"
                    | "tier"
                    | "tier_reason"
                    | "pin"
                    | "owned_paths"
                    | "merge_from_steps"
                    | "git_join_only"
                    | "blackboard_reads"
                    | "blackboard_writes"
                    | "roadmap_ref"
                    | "delegation"
                    | "convergence"
                    | "map"
            ) {
                return Err(ClientError::InvalidParams(format!(
                    "steps[{idx}] : champ inconnu '{k}'. Champs acceptés : step_id, depends_on, base_from_step, pass_dependency_results, when, when_outcomes, model_tier, tier, tier_reason, pin, owned_paths, merge_from_steps, git_join_only, blackboard_reads, blackboard_writes, roadmap_ref, delegation, convergence, map. {GRAPH_MINIMAL_EXAMPLE} {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
        }
        let step_tier = match step_obj.get("tier") {
            None | Some(Value::Null) => None,
            Some(v) => Some(parse_capability_class_field(
                v,
                &format!("steps[{idx}].tier"),
            )?),
        };
        let step_tier_reason = parse_tier_reason_opt(
            step_obj.get("tier_reason"),
            &format!("steps[{idx}].tier_reason"),
        )?;
        let step_pin = match step_obj.get("pin") {
            None | Some(Value::Null) => None,
            Some(v) => Some(parse_delegation_pin(v, &format!("steps[{idx}].pin"))?),
        };
        let owned_paths = match step_obj.get("owned_paths") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(arr)) if arr.len() <= 32 => {
                let mut out = Vec::with_capacity(arr.len());
                for item in arr {
                    let g = item.as_str().ok_or_else(|| {
                        ClientError::InvalidParams(format!(
                            "steps[{idx}].owned_paths doit contenir des chaines glob."
                        ))
                    })?;
                    crate::pre_verify_guards::validate_safe_glob(g).map_err(|e| {
                        ClientError::InvalidParams(format!(
                            "steps[{idx}].owned_paths ('{g}') : {e}"
                        ))
                    })?;
                    out.push(g.trim().to_string());
                }
                out
            }
            _ => {
                return Err(ClientError::InvalidParams(format!(
                    "steps[{idx}].owned_paths doit etre un tableau de 0 a 32 motifs glob."
                )));
            }
        };
        let merge_from_steps = match step_obj.get("merge_from_steps") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(arr)) if arr.len() <= 256 => arr
                .iter()
                .map(|v| {
                    v.as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty() && s.len() <= 64)
                        .map(str::to_string)
                        .ok_or_else(|| {
                            ClientError::InvalidParams(format!(
                                "steps[{idx}].merge_from_steps doit contenir des step_id non vides."
                            ))
                        })
                })
                .collect::<Result<Vec<_>, _>>()?,
            _ => {
                return Err(ClientError::InvalidParams(format!(
                    "steps[{idx}].merge_from_steps doit etre un tableau de 0 a 256 step_id."
                )));
            }
        };
        let git_join_only = match step_obj.get("git_join_only") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(b)) => *b,
            _ => {
                return Err(ClientError::InvalidParams(format!(
                    "steps[{idx}].git_join_only doit etre un booleen."
                )));
            }
        };
        if git_join_only && merge_from_steps.is_empty() {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}] : git_join_only=true exige au moins une etape amont dans merge_from_steps."
            )));
        }
        let step_roadmap_ref = match step_obj.get("roadmap_ref") {
            None | Some(Value::Null) => None,
            Some(v) => Some(parse_roadmap_ref(v, &format!("steps[{idx}].roadmap_ref"))?),
        };
        let step_id = step_obj
            .get("step_id")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty() && s.len() <= 64)
            .ok_or_else(|| {
                ClientError::InvalidParams(format!(
                    "steps[{idx}].step_id requis (1..=64). {GRAPH_LOCAL_REFUSAL_FOOTER}"
                ))
            })?
            .to_string();
        let depends_on = match step_obj.get("depends_on") {
            None => Vec::new(),
            Some(Value::Array(arr)) => arr
                .iter()
                .map(|v| {
                    v.as_str()
                        .filter(|s| !s.trim().is_empty())
                        .map(str::to_string)
                        .ok_or_else(|| {
                            ClientError::InvalidParams(format!(
                                "steps[{idx}].depends_on doit contenir des chaînes non vides. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                            ))
                        })
                })
                .collect::<Result<Vec<_>, _>>()?,
            _ => {
                return Err(ClientError::InvalidParams(format!(
                    "steps[{idx}].depends_on doit être un tableau de chaînes. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
        };
        let pass_dependency_results = match step_obj.get("pass_dependency_results") {
            None => true,
            Some(Value::Bool(b)) => *b,
            _ => {
                return Err(ClientError::InvalidParams(format!(
                    "steps[{idx}].pass_dependency_results doit être un booléen. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
        };
        let when = match step_obj.get("when") {
            None => GraphStepCondition::AllSucceeded,
            Some(Value::String(s)) if s == "all_succeeded" => GraphStepCondition::AllSucceeded,
            Some(Value::String(s)) if s == "any_failed" => GraphStepCondition::AnyFailed,
            Some(Value::String(s)) if s == "on_outcome" => GraphStepCondition::OnOutcome,
            _ => {
                return Err(ClientError::InvalidParams(format!(
                    "steps[{idx}].when invalide (all_succeeded | any_failed | on_outcome). {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
        };
        let when_outcomes = match step_obj.get("when_outcomes") {
            None => Vec::new(),
            Some(Value::Array(arr)) => arr
                .iter()
                .map(|v| {
                    v.as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .ok_or_else(|| {
                            ClientError::InvalidParams(format!(
                                "steps[{idx}].when_outcomes doit contenir des chaînes non vides. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                            ))
                        })
                })
                .collect::<Result<Vec<_>, _>>()?,
            _ => {
                return Err(ClientError::InvalidParams(format!(
                    "steps[{idx}].when_outcomes doit être un tableau de chaînes. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
        };
        match when {
            GraphStepCondition::AllSucceeded if !when_outcomes.is_empty() => {
                return Err(ClientError::InvalidParams(format!(
                    "steps[{idx}].when_outcomes n'est autorisé qu'avec when='on_outcome'. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
            GraphStepCondition::AnyFailed if depends_on.is_empty() => {
                return Err(ClientError::InvalidParams(format!(
                    "steps[{idx}] : when='any_failed' exige au moins une dépendance dans depends_on. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
            GraphStepCondition::AnyFailed if !when_outcomes.is_empty() => {
                return Err(ClientError::InvalidParams(format!(
                    "steps[{idx}].when_outcomes n'est autorisé qu'avec when='on_outcome'. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
            GraphStepCondition::OnOutcome => {
                if depends_on.is_empty() {
                    return Err(ClientError::InvalidParams(format!(
                        "steps[{idx}] : when='on_outcome' exige au moins une dépendance dans depends_on. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                    )));
                }
                if when_outcomes.is_empty() || when_outcomes.len() > 8 {
                    return Err(ClientError::InvalidParams(format!(
                        "steps[{idx}].when_outcomes exige 1 à 8 issues autorisées. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                    )));
                }
                for outcome in &when_outcomes {
                    if !matches!(
                        outcome.as_str(),
                        "failed"
                            | "stagnated"
                            | "max_iterations_reached"
                            | "escalated"
                            | "gate_unavailable"
                            | "verdict_unparseable"
                            | "budget_exhausted"
                    ) {
                        return Err(ClientError::InvalidParams(format!(
                            "steps[{idx}].when_outcomes : issue '{outcome}' invalide (autorisées : failed, stagnated, max_iterations_reached, escalated, gate_unavailable, verdict_unparseable, budget_exhausted ; jamais cancelled). {GRAPH_LOCAL_REFUSAL_FOOTER}"
                        )));
                    }
                }
            }
            _ => {}
        }
        let model_tier = match step_obj.get("model_tier") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if s == "light" => Some(GraphModelTier::Light),
            Some(Value::String(s)) if s == "standard" => Some(GraphModelTier::Standard),
            Some(Value::String(s)) if s == "frontier" => Some(GraphModelTier::Frontier),
            _ => {
                return Err(ClientError::InvalidParams(format!(
                    "steps[{idx}].model_tier invalide (light | standard | frontier). {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
        };
        let blackboard_reads = parse_blackboard_key_list(
            step_obj.get("blackboard_reads"),
            &format!("steps[{idx}].blackboard_reads"),
            16,
        )?;
        let blackboard_writes = parse_blackboard_key_list(
            step_obj.get("blackboard_writes"),
            &format!("steps[{idx}].blackboard_writes"),
            8,
        )?;
        let mut base_from_step = match step_obj.get("base_from_step") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if !s.trim().is_empty() && s.len() <= 64 => {
                Some(s.trim().to_string())
            }
            _ => {
                return Err(ClientError::InvalidParams(format!(
                    "steps[{idx}].base_from_step doit être un step_id non vide (1..=64). {GRAPH_LOCAL_REFUSAL_FOOTER}"
                )));
            }
        };
        let raw_del = step_obj.get("delegation").ok_or_else(|| {
            ClientError::InvalidParams(format!(
                "steps[{idx}].delegation requis. {GRAPH_MINIMAL_EXAMPLE} {GRAPH_LOCAL_REFUSAL_FOOTER}"
            ))
        })?;
        // Accepter aussi `delegation.workspace.base_from_step` comme sucre syntaxique et le remonter
        // au niveau de l'étape sans altérer `WorkspaceRequest` sur le fil protocolaire.
        let mut normalized_del;
        let del_for_parse = if raw_del.pointer("/workspace/base_from_step").is_some() {
            normalized_del = raw_del.clone();
            let ws_base = normalized_del
                .as_object_mut()
                .and_then(|o| o.get_mut("workspace"))
                .and_then(Value::as_object_mut)
                .and_then(|ws| ws.remove("base_from_step"));
            match ws_base {
                Some(Value::Null) | None => {}
                Some(Value::String(s)) if !s.trim().is_empty() && s.len() <= 64 => {
                    let s = s.trim().to_string();
                    if let Some(existing) = &base_from_step
                        && existing != &s
                    {
                        return Err(ClientError::InvalidParams(format!(
                            "steps[{idx}] : base_from_step ('{existing}') contredit delegation.workspace.base_from_step ('{s}'). {GRAPH_LOCAL_REFUSAL_FOOTER}"
                        )));
                    }
                    base_from_step = Some(s);
                }
                _ => {
                    return Err(ClientError::InvalidParams(format!(
                        "steps[{idx}].delegation.workspace.base_from_step doit être un step_id non vide (1..=64). {GRAPH_LOCAL_REFUSAL_FOOTER}"
                    )));
                }
            }
            &normalized_del
        } else {
            raw_del
        };
        let mut delegation = parse_auto_delegate_object(
            del_for_parse,
            &format!("steps[{idx}].delegation"),
            format!("{request_id}:{step_id}"),
        )?;
        let del_tier_reason = del_for_parse
            .as_object()
            .and_then(|o| o.get("tier_reason"))
            .and_then(Value::as_str)
            .map(str::trim);
        let step_needs_s = step_tier == Some(bridget_transport::protocol::CapabilityClass::S)
            || model_tier == Some(GraphModelTier::Frontier);
        enforce_tier_s_justification(
            step_needs_s,
            step_tier_reason.as_deref().or(del_tier_reason),
            step_pin
                .as_ref()
                .map(|p| p.reason.as_str())
                .or_else(|| delegation.pin.as_ref().map(|p| p.reason.as_str())),
            &format!("steps[{idx}]"),
            &mut delegation.task,
        )?;
        enforce_class_s_model_confirmation(
            delegation.model.as_deref(),
            step_pin.as_ref().or(delegation.pin.as_ref()),
            step_needs_s,
            &format!("steps[{idx}]"),
            &mut delegation.task,
        )?;
        enforce_machine_pin_justification(
            delegation.machine_id.as_deref(),
            step_pin.as_ref().or(delegation.pin.as_ref()),
            &format!("steps[{idx}]"),
            &mut delegation.task,
        )?;
        let convergence = match step_obj.get("convergence") {
            None | Some(Value::Null) => None,
            Some(raw_conv) => Some(parse_convergence_loop(
                raw_conv,
                idx,
                &request_id,
                &step_id,
            )?),
        };
        let map = match step_obj.get("map") {
            None | Some(Value::Null) => None,
            Some(raw_map) => Some(parse_graph_map(raw_map, idx)?),
        };
        if map.is_some() && convergence.is_some() {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}] : map et convergence sont mutuellement exclusifs sur une même étape ; placez map sur l'étape amont (workspace='worktree') puis enchaînez une étape aval depends_on/merge_from_steps avec git_join_only=true et convergence. {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
        if map.as_ref().is_some_and(|m| m.max_concurrency > 1)
            && delegation.posture != Some(SpawnPosture::Discovery)
            && matches!(delegation.workspace, Some(WorkspaceRequest::Shared {}))
        {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}] : map avec max_concurrency > 1 en écriture est interdit avec workspace='shared'. Utilisez workspace='worktree', posture='discovery' ou max_concurrency=1. {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
        if convergence
            .as_ref()
            .and_then(|c| c.escalation.as_ref())
            .is_some_and(|e| e.candidates > 1)
            && delegation.posture != Some(SpawnPosture::Discovery)
            && matches!(delegation.workspace, Some(WorkspaceRequest::Shared {}))
        {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}] : convergence.escalation.candidates > 1 exige une isolation worktree (interdit avec workspace='shared' hors posture 'discovery'). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
        if convergence.as_ref().is_some_and(|c| c.gate.is_some())
            && delegation.posture == Some(SpawnPosture::Discovery)
        {
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}] : convergence.gate est interdit sur une étape en posture 'discovery'. {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
        if base_from_step.is_none()
            && delegation.expected_base_commit.is_none()
            && matches!(
                delegation.workspace,
                Some(WorkspaceRequest::Worktree { .. } | WorkspaceRequest::CommitView {})
            )
        {
            let hint = if let Some(first_dep) = depends_on.first() {
                format!(
                    " Ajoutez steps[{idx}].base_from_step='{first_dep}' (pour hériter du commit de l'étape amont) ou steps[{idx}].delegation.expected_base_commit (SHA Git complet de 40 hex)."
                )
            } else {
                format!(
                    " Ajoutez steps[{idx}].delegation.expected_base_commit (SHA Git complet de 40 hex)."
                )
            };
            return Err(ClientError::InvalidParams(format!(
                "steps[{idx}] ('{step_id}') : workspace='worktree' ou 'commit_view' exige steps[{idx}].delegation.expected_base_commit ou steps[{idx}].base_from_step.{hint} {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
        for m_step in &merge_from_steps {
            if !depends_on.iter().any(|d| d == m_step) {
                return Err(ClientError::InvalidParams(format!(
                    "steps[{idx}] ('{step_id}') : merge_from_steps reference '{m_step}' qui doit figurer dans depends_on."
                )));
            }
        }
        steps.push(DelegateGraphStep {
            step_id,
            depends_on,
            base_from_step,
            pass_dependency_results,
            when,
            when_outcomes,
            model_tier,
            tier: step_tier,
            pin: step_pin,
            owned_paths,
            merge_from_steps,
            git_join_only,
            blackboard_reads,
            blackboard_writes,
            roadmap_ref: step_roadmap_ref,
            delegation,
            convergence,
            map,
        });
    }

    if on_failure == GraphFailurePolicy::CancelGraph
        && steps
            .iter()
            .any(|s| s.when != GraphStepCondition::AllSucceeded)
    {
        return Err(ClientError::InvalidParams(format!(
            "on_failure='cancel_graph' est incompatible avec les branches de repli (when != 'all_succeeded') : utilisez on_failure='stop_dependents'. {GRAPH_LOCAL_REFUSAL_FOOTER}"
        )));
    }

    validate_dag_topology_locally(&steps)?;
    co_locate_base_steps(&mut steps)?;

    Ok(DelegateGraphRequest {
        request_id,
        title,
        on_failure,
        notify_policy,
        budget,
        on_complete_handoff,
        roadmap_ref,
        on_approve_land,
        steps,
    })
}

fn parse_graph_specialist_handoff(raw: &Value) -> Result<GraphSpecialistHandoff, ClientError> {
    let decoded = raw
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .filter(Value::is_object);
    let value = decoded.as_ref().unwrap_or(raw);
    let obj = value.as_object().ok_or_else(|| {
        ClientError::InvalidParams(format!(
            "on_complete_handoff doit être un objet {{role_id, project_id?, message?, include_blackboard?, include_commits?, on_states?}}. {GRAPH_LOCAL_REFUSAL_FOOTER}"
        ))
    })?;
    for k in obj.keys() {
        if !matches!(
            k.as_str(),
            "role_id"
                | "project_id"
                | "message"
                | "include_blackboard"
                | "include_commits"
                | "on_states"
        ) {
            return Err(ClientError::InvalidParams(format!(
                "on_complete_handoff : champ inconnu '{k}'. Champs acceptés : role_id, project_id, message, include_blackboard, include_commits, on_states. {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    }
    let role_id = obj
        .get("role_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .ok_or_else(|| {
            ClientError::InvalidParams(format!(
                "on_complete_handoff.role_id requis (1..=128 caractères). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            ))
        })?
        .to_string();
    let project_id = match obj.get("project_id") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.trim().is_empty() && s.len() <= 256 => {
            Some(s.trim().to_string())
        }
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "on_complete_handoff.project_id invalide (1..=256 caractères). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    let message = match obj.get("message") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.trim().is_empty() && s.len() <= 4096 => Some(s.clone()),
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "on_complete_handoff.message invalide (1..=4096 octets). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    let include_blackboard = match obj.get("include_blackboard") {
        None => true,
        Some(Value::Bool(b)) => *b,
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "on_complete_handoff.include_blackboard doit être un booléen. {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    let include_commits = match obj.get("include_commits") {
        None => true,
        Some(Value::Bool(b)) => *b,
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "on_complete_handoff.include_commits doit être un booléen. {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    let on_states = match obj.get("on_states") {
        None => vec!["completed".into()],
        Some(Value::Array(arr)) if !arr.is_empty() && arr.len() <= 4 => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item.as_str().ok_or_else(|| {
                    ClientError::InvalidParams(format!(
                        "on_complete_handoff.on_states doit contenir des chaînes parmi completed, partial_failure, failed, cancelled. {GRAPH_LOCAL_REFUSAL_FOOTER}"
                    ))
                })?;
                if !matches!(s, "completed" | "partial_failure" | "failed" | "cancelled") {
                    return Err(ClientError::InvalidParams(format!(
                        "on_complete_handoff.on_states : état inconnu '{s}' (acceptés : completed, partial_failure, failed, cancelled). {GRAPH_LOCAL_REFUSAL_FOOTER}"
                    )));
                }
                if !out.iter().any(|existing| existing == s) {
                    out.push(s.to_string());
                }
            }
            out
        }
        _ => {
            return Err(ClientError::InvalidParams(format!(
                "on_complete_handoff.on_states doit être un tableau non vide (1..=4 états terminaux). {GRAPH_LOCAL_REFUSAL_FOOTER}"
            )));
        }
    };
    Ok(GraphSpecialistHandoff {
        role_id,
        project_id,
        message,
        include_blackboard,
        include_commits,
        on_states,
    })
}

pub(crate) fn tools(brief_schema: &Value) -> Vec<Value> {
    let workspace_schema = json!({"oneOf":[
        {"type":"object","properties":{"strategy":{"const":"shared","description":"Dossier partagé : strategy est le seul champ autorisé. Le SHA source appartient à expected_base_commit ; ne pas ajouter base_ref ou branch. Peut renvoyer workspace_busy si un worktree descendant est actif sur le même dépôt ; en lecture seule, préférer strategy=commit_view avec posture=discovery."}},"required":["strategy"],"additionalProperties":false},
        {"type":"object","properties":{"strategy":{"const":"worktree","description":"Dossier de travail isolé : seuls strategy et les chaînes facultatives base_ref et branch sont acceptés."},"base_ref":{"type":"string","description":"Référence Git disponible dans cwd sur la machine du parent. Pour une base figée, fournir le même SHA complet que expected_base_commit ; un nom de branche peut avancer. Un commit présent uniquement sur la destination doit d’abord être récupéré dans le dépôt source."},"branch":{"type":"string"}},"required":["strategy"],"additionalProperties":false}
    ]});
    let convergence_schema = json!({
        "type":"object",
        "description":"Boucle de convergence adaptative sur cette étape (le DAG global reste acyclique). Exécute gate (0 jeton) avant verify ; le vérificateur rend une ligne JSON fermée {\"verdict\":\"approve\"|\"revise\"|\"escalate\",\"reason\":\"...\",\"blocking_points\":[...]}.",
        "properties":{
            "verify":{"type":"object","description":"Mission vérificateur au format bridget_auto_delegate (recommandé : posture='discovery', workspace.strategy='commit_view')."},
            "max_iterations":{"type":"integer","minimum":2,"maximum":5,"default":3,"description":"Nombre maximal d'itérations du palier initial (2 à 5, défaut 3)."},
            "stop_on_stagnation":{"type":"boolean","default":true,"description":"Arrête (ou déclenche escalation) si un commit ou une empreinte bloquante se répète dans le palier (stagnation et oscillation A->B->A)."},
            "different_provider":{"type":"boolean","default":false,"description":"Préfère un moteur fournisseur orthogonal au producteur pour verify (repli gracieux si indisponible)."},
            "gate":{"type":"object","description":"Porte déterministe 0 jeton (argv sans shell) exécutée dans le worktree du producteur avant verify ; exige posture development.","properties":{"argv":{"type":"array","minItems":1,"maxItems":32,"items":{"type":"string"}},"timeout_secs":{"type":"integer","minimum":5,"maximum":300,"default":120}},"required":["argv"],"additionalProperties":false},
            "pre_verify":{"type":"object","description":"Pré-vérificateur rapide optionnel (défaut Classe B, <= 180 s) exécuté avant verify pour intercepter les omissions évidentes sans refroidir le cache producteur.","properties":{"tier":{"type":"string","enum":["S","A","B","C","frontier","standard","light"],"default":"B"},"reply_timeout_secs":{"type":"integer","minimum":30,"maximum":600,"default":180},"different_provider":{"type":"boolean","default":true}},"additionalProperties":false},
            "escalation":{"type":"object","description":"Escalade bornée unique vers un palier 1 (sur stagnation/plafond, jamais sur verdict escalate). Exige au moins une surcharge effective : engine, model, effort, machine_id ou candidates >= 2 (candidates=1 seul est refusé).","properties":{"engine":{"type":"string"},"model":{"type":"string"},"effort":{"type":"string"},"machine_id":{"type":"string"},"extra_iterations":{"type":"integer","minimum":1,"maximum":3,"default":2},"on_stagnation":{"type":"boolean","default":true},"on_max_iterations":{"type":"boolean","default":true},"candidates":{"type":"integer","minimum":1,"maximum":3,"default":1,"description":"Candidats parallèles Best-of-N sur escalade (1..=3 ; 1 seulement si engine, model, effort ou machine_id est fourni, sinon 2..=3 ; plafonné à 2 sans gate)."}},"additionalProperties":false}
        },
        "required":["verify"],
        "additionalProperties":false
    });
    let map_schema = json!({
        "type":"object",
        "description":"Même consigne appliquée à chaque élément de items : Bridget lance une mission par élément (au plus max_concurrency à la fois, chacune dans son worktree) et suit leur état. À utiliser au lieu de plusieurs étapes ou graphes presque identiques. Assembler ensuite par une étape aval merge_from_steps + git_join_only. Exclusif avec convergence.",
        "properties":{
            "items":{"type":"array","minItems":MIN_GRAPH_MAP_ITEMS,"maxItems":MAX_GRAPH_MAP_ITEMS,"items":{"type":"string","minLength":1,"maxLength":MAX_GRAPH_MAP_ITEM_BYTES},"description":"2 à 1 000 éléments indépendants à traiter (64 Kio par élément)."},
            "max_concurrency":{"type":"integer","minimum":1,"maximum":MAX_GRAPH_MAP_CONCURRENCY,"default":DEFAULT_GRAPH_MAP_CONCURRENCY,"description":"Nombre maximal de workers parallèles (1 à 64 selon postes disponibles, défaut 2)."},
            "reuse_workers":{"type":"boolean","default":true,"description":"Réutilise les workers chauds via Continue pour maximiser le cache KV."},
            "fail_fast":{"type":"boolean","default":false,"description":"Si true, saute les items restants au premier échec."}
        },
        "required":["items"],
        "additionalProperties":false
    });
    let project_mapping_schema = json!({
        "type":"string","minLength":1,"maxLength":256,
        "description":"Identifiant facultatif d’une correspondance Bridget. Omettre pour laisser Bridget la résoudre depuis le dossier source attesté. Lorsqu’un lien Kairn est fourni, son identifiant de projet se renseigne dans roadmap_ref.project_id."
    });
    let roadmap_ref_schema = json!({
        "type":"object",
        "description":"Reference Kairn optionnelle (Spec 323) reliant cette mission ou ce graphe a un chantier/lot roadmap.",
        "properties":{
            "project_id":{"type":"string","minLength":1,"maxLength":64,"pattern":"^[A-Za-z0-9._-]+$","description":"Identifiant du projet dans Kairn."},
            "item_id":{"type":"string","minLength":1,"maxLength":128,"pattern":"^[A-Za-z0-9._-]+$"},
            "url":{"type":"string","minLength":1,"maxLength":512,"description":"Lien https:// vers la fiche Kairn (optionnel)."}
        },
        "required":["project_id","item_id"],
        "additionalProperties":false
    });
    let pin_schema = json!({
        "type":"object",
        "description":"Épinglage explicite et motivé d'un modèle, moteur ou serveur (Spec 326). Exige reason (1..=240 car.).",
        "properties":{
            "model":{"type":"string","minLength":1,"maxLength":256},
            "engine":{"type":"string","minLength":1,"maxLength":256},
            "machine_id":{"type":"string","minLength":1,"maxLength":256},
            "reason":{"type":"string","minLength":1,"maxLength":240},
            "strict":{"type":"boolean","default":false,"description":"false par defaut (preference souple : Bridget bascule automatiquement vers une autre machine/compte en ligne si la cible est epuisee ou indisponible). Passer true uniquement en cas de contrainte materielle absolue."}
        },
        "required":["reason"],
        "additionalProperties":false
    });
    let tier_schema = json!({
        "type":"string",
        "enum":["A","B","C","S","standard","light","frontier"],
        "description":"Classe de capacité demandée : A par défaut (développement, bugs, revues), B/C pour tâches rapides ou pré-vérifications, S réservé aux exceptions (algorithme/architecture critique ou reprise après échec de A) avec tier_reason obligatoire."
    });
    let tier_reason_schema = json!({
        "type":"string",
        "minLength":12,
        "maxLength":240,
        "description":"Justification obligatoire (12 à 240 caractères) dès que tier='S' (ou frontier), expliquant pourquoi la classe A ne suffit pas."
    });
    let land_policy_schema = json!({
        "type":"object",
        "description":"Atterrissage Git sécurisé en worktree détaché sous verrou fichier sans jamais toucher un checkout principal sale (Spec 326).",
        "properties":{
            "enabled":{"type":"boolean","default":true},
            "target_branch":{"type":"string","minLength":1,"maxLength":128,"default":"main"},
            "run_gate_on_batch":{"type":"boolean","default":true}
        },
        "additionalProperties":false
    });
    let graph_step_schema = json!({
        "type":"object",
        "properties":{
            "step_id":{"type":"string","minLength":1,"maxLength":64},
            "depends_on":{"type":"array","items":{"type":"string"}},
            "base_from_step":{"type":"string","minLength":1,"maxLength":64,"description":"Étape amont (dans depends_on) dont le commit validé (head_commit) initialise le worktree ou commit_view de cette étape sans fusion intermédiaire (accepté aussi dans delegation.workspace.base_from_step)."},
            "pass_dependency_results":{"type":"boolean","default":true},
            "when":{"type":"string","enum":["all_succeeded","any_failed","on_outcome"],"default":"all_succeeded","description":"Condition de déclenchement sur depends_on : all_succeeded (défaut), any_failed (repli si une dépendance échoue, jamais sur cancelled) ou on_outcome (repli ciblé sur when_outcomes)."},
            "when_outcomes":{"type":"array","items":{"type":"string","enum":["failed","stagnated","max_iterations_reached","escalated","gate_unavailable","verdict_unparseable","budget_exhausted"]},"description":"Issues d'échec déclenchant l'étape lorsque when='on_outcome'."},
            "model_tier":{"type":"string","enum":["light","standard","frontier"],"description":"Palier de coût/capacité souhaité (light | standard | frontier) sans écraser un delegation.model explicite."},
            "tier":tier_schema.clone(),
            "tier_reason":tier_reason_schema.clone(),
            "pin":pin_schema.clone(),
            "owned_paths":{"type":"array","maxItems":32,"items":{"type":"string","minLength":1,"maxLength":256},"description":"Motifs glob restreignant les chemins modifiables par cette étape parallèle."},
            "merge_from_steps":{"type":"array","maxItems":256,"items":{"type":"string","minLength":1,"maxLength":64},"description":"Étapes amont de depends_on dont le coordinateur fusionne les commits dans son dépôt (git_join). Le pin de l’agent ne déplace pas la fusion. Le coordinateur doit pouvoir lire les commits distants par SSH."},
            "git_join_only":{"type":"boolean","default":false,"description":"Le coordinateur (daemon_host de bridget_status) assemble les commits de merge_from_steps sans producteur et exécute la gate locale, même avec un pin strict. Si cet hôte est exclu, ne soumettez pas ce graphe. Un pin de verify sur un autre poste ne garantit pas l’accès au commit."},
            "blackboard_reads":{"type":"array","maxItems":16,"items":{"type":"string","minLength":1,"maxLength":64},"description":"Clés du tableau noir du graphe injectées en lecture dans le prompt de l'étape."},
            "blackboard_writes":{"type":"array","maxItems":8,"items":{"type":"string","minLength":1,"maxLength":64},"description":"Clés du tableau noir que cette étape est autorisée à publier via {\"blackboard\":{...}}."},
            "roadmap_ref":roadmap_ref_schema,
            "delegation":{"type":"object","description":"Mission producteur au format bridget_auto_delegate."},
            "convergence":convergence_schema,
            "map":map_schema
        },
        "required":["step_id","delegation"],
        "additionalProperties":false
    });
    let mut definitions = vec![
        json!({"name":"bridget_specialists","description":"Catalogue des spécialistes. Fournir version:1 comme nombre JSON (sans guillemets) à chaque appel. Lecture : action search (role_id obligatoire ; optionnels : project_id, cursor, limit), list (sans filtre de rôle) avec cursor/limit optionnels, ou get (specialist_agent_id requis). Le champ query sert uniquement à memory_recall. Exemple : {version:1,action:search,role_id:mainteneur-bridget}. L’action catalogue n’existe pas. Le schéma expose les autres actions de profils, rôles et mémoire sourcée. Déclarer ses rôles ne donne aucun droit. request_role conserve sa clé et choisit un seul responsable sauf demande explicite de groupe ; request_status relit la demande sans réveil. Une activation durable ou un mandat permanent exige l'administration humaine. Budget Bridget sans plafond par défaut ; restrictions techniques et fournisseur restent distinctes.","inputSchema":specialists_schema(),"annotations":{"readOnlyHint":false,"destructiveHint":false,"idempotentHint":true}}),
        json!({"name":"bridget_read_commit_file","description":"Rend disponible un fichier omis dans la vue privée du commit exact de sa tâche active. path est le chemin relatif indiqué dans la carte de la vue (section omitted_at_export), sans ../ ni chemin absolu. Un chemin absent du commit (fichier supprimé) ou non régulier (lien symbolique, sous-module) renvoie un refus unsupported_path sans incident Bridget. Sans task_id, l'enfant lit sa propre tâche ; avec task_id, le parent doit en être propriétaire. Copie privée contrôlée, aucun changement du dépôt source, de la base, des comptes ou des droits. Un fichier existant divergent n'est jamais écrasé. Après succès, lire le chemin de données renvoyé. Une ancienne tâche clôturée ne redémarre pas par cette lecture.",
            "inputSchema":{"type":"object","properties":{"task_id":{"type":"string","minLength":1,"maxLength":128},
                "path":{"type":"string","minLength":1,"maxLength":4096}},"required":["path"],"additionalProperties":false},
            "annotations":{"readOnlyHint":false,"destructiveHint":false,"idempotentHint":true}}),
        json!({"name":"bridget_refresh_models","description":"Demande une nouvelle observation des modèles annoncés par Codex sur les serveurs. Aucun login, modèle, profil, droit ou mission modifié. La réponse requested n’atteste pas une lecture terminée : relire ensuite bridget_capabilities et fleet.connection_catalogues. Une demande par serveur au plus toutes les 30 secondes. Un ancien worker reste non vérifié.","inputSchema":{"type":"object","properties":{"machine_id":{"type":"string","minLength":1,"maxLength":256}},"additionalProperties":false},"annotations":{"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false}}),
        json!({"name":"bridget_capabilities","description":"Catalogue natif : providers contient les verdicts locaux sur la machine d’origine ; ces refus ne décrivent pas les serveurs. fleet.options donne les choix distants déclarés pour auto_delegate (machine_id, engine, model). Vue compacte par défaut (compact=true) pour limiter les tokens ; passer compact=false pour le catalogue complet, ou filtrer par machine_id/engine. Fonctionne sans T3.","inputSchema":{"type":"object","properties":{"machine_id":{"type":"string","minLength":1,"maxLength":256,"description":"Filtre optionnel sur une machine précise (ex. cartae)."},"engine":{"type":"string","minLength":1,"maxLength":128,"description":"Filtre optionnel sur un moteur précis (ex. codex, claude, antigravity)."},"compact":{"type":"boolean","default":true,"description":"true par défaut (vue synthétique sobre) ; passer false pour le catalogue détaillé complet."}},"additionalProperties":false},"annotations":{"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true}}),
        json!({"name":"bridget_delegate","description":"Crée un enfant Bridget et remet sa mission en un appel natif. Conserver request_id sur retry identique ; tâche, résultat et annulation appartiennent au parent. keep_alive_secs garde l'enfant après la remise pour une nouvelle ronde. Le brief est déclaré par le parent ; sources_not_verified : aucune source citée n'est vérifiée. Le journal peut être lu plus largement que l'enfant ; aucun secret dans le brief. Corps du dossier ≤ 16 Kio, refusé plutôt que tronqué.","inputSchema":{"type":"object","properties":{"quota_fallback_authorized":{"type":"boolean","description":"true seulement après accord humain explicite pour une bascule de moteur ou de compte en cas de quota dans cette mission. Absent/faux : question humaine. Aucun droit ni budget supplémentaire."},"request_id":{"type":"string","minLength":1,"maxLength":128},"agent_type":{"type":"string"},"model":{"type":"string"},"effort":{"type":["string","null"]},"task":{"type":"string","minLength":1,"maxLength":65536},"machine_id":{"type":"string","minLength":1,"maxLength":256,"description":"Machine de destination de la mission. Vérifier les prérequis propres au projet : données externes, accès SSH et outils ne sont pas garantis par le placement du dépôt. Le champ cwd reste le dossier source sur la machine du parent."},"project_id":project_mapping_schema,"cwd":{"type":"string","minLength":1,"description":"Chemin absolu du dossier source sur la machine du parent appelant. Même avec machine_id distant, ne pas fournir le chemin de destination ; Bridget traduit le chemin via le mapping du projet."},"posture":{"type":"string","enum":["discovery","development"],"description":"Omettre pour hériter des droits attestés du parent. discovery réduit à la lecture seule ; avec Claude/GLM, seuls Read, Glob et Grep sont permis, sans WebSearch, WebFetch ni Bash. Aucun navigateur ni outil de développement web : ne convient ni à une recherche web ni à la visite d’un site. Changer de machine ne lève pas cette limite. development reste borné par les droits du parent."},"context":{"type":"string","enum":["neutral"],"description":"Lecteur neutre : le modèle reçoit seulement task, sans consignes, mémoire, dossier, outil ni nom du demandeur. Exige posture=discovery et Claude, sans brief ; mettre dans task tout ce qu’il doit lire. Claude y ajoute l’adresse de son compte. Omettre pour une mission ordinaire."},"reply_timeout":{"type":"integer","minimum":60,"maximum":bridget_transport::protocol::MAX_EXACT_DURATION_SECS,"description":"Sans durée imposée par défaut, dans la limite du parent. Pour limiter chaque ronde, indiquez sa durée en secondes à compter de la remise, par exemple 14400 (4 h). Seule une nouvelle ronde renouvelle la durée, jamais un rejeu. Les délais wait_timeout et keep_alive_secs restent indépendants."},"workspace":workspace_schema,"child_requests":{"type":"string","enum":["deny","forward"],"description":"Remonter les demandes de l’enfant Codex ; absent : deny, politique inchangée."},"keep_alive_secs":{"type":"integer","minimum":60,"maximum":7200,"description":"Durée de garde après la remise du résultat, entre 60 et 7200 secondes (2 h) ; absent : aucune garde. La garde conserve une place de flotte ; un ACK ne la libère pas. reply_timeout ne prolonge pas cette garde. Chaque tâche est bornée à huit rondes, première mission comprise ; consulter round_limit et rounds_remaining."},"resume_on_limit":{"type":"boolean","description":"Attendre puis reprendre après une limite d’usage attestée ; absent ou faux : inactif. Au plus 6 h et 2 rondes, même fournisseur."},"brief":brief_schema,"fallback":{"type":"array","minItems":1,"maxItems":3,"items":{"type":"object","properties":{"agent_type":{"type":"string","minLength":1},"model":{"type":"string","minLength":1},"effort":{"type":"string","minLength":1}},"required":["agent_type","model"],"additionalProperties":false}}},"required":["request_id","agent_type","model","task","cwd"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"destructiveHint":true,"idempotentHint":true,"openWorldHint":true}}),
        json!({"name":"bridget_auto_delegate","description":"Demande une admission de flotte V2. Les axes machine, moteur, connexion, modèle et effort restent indépendants. Omettre agent_type : utiliser engine pour le moteur et, seulement si nécessaire, connection_id issu du catalogue pour une connexion précise. cwd désigne le dossier source sur la machine du parent ; machine_id désigne la destination. expected_base_commit est obligatoire dans un dépôt Git, en worktree ou pour compilation ; hors Git seulement, general/shared peut l’omettre : dossier local sur la machine source, ou dossier distant déjà présent et mappé ; aucun transfert automatique hors Git. La stratégie commit_view exige explicitement posture=discovery et expected_base_commit ; pour écrire, utiliser shared ou worktree avec posture=development. Il exige un SHA complet (40 caractères hexadécimaux (SHA-1)). Conserver request_id au rejeu strict. Un maître sans auto_delegate_v2 refuse explicitement. Après une réponse perdue, conserver le propriétaire, la request_id et l’enveloppe complète. Un rejeu strict retrouve une tâche admise mais peut admettre la mission si elle n’avait jamais été reçue : seulement si le mandat reste valide. guichet_request_status ne consulte pas ces admissions natives. Le placement du dépôt ne transmet ni données externes ni clés ou alias SSH : vérifier ces prérequis sur la destination. Une admission devenue périmée s’annule avec bridget_cancel, kind=admission, id=request_id.","inputSchema":{"type":"object","properties":{"quota_fallback_authorized":{"type":"boolean","description":"true seulement si l’utilisateur a déjà autorisé explicitement le changement de moteur ou de compte en cas de quota pour cette mission. Omettre sinon : une question humaine sera ouverte après un refus fournisseur constaté. Aucun accord n’est déduit du choix automatique initial ; aucun droit ni budget supplémentaire."},"resume_on_limit":{"type":"boolean","default":true,"description":"Attendre puis reprendre automatiquement après une limite de quota attestée (défaut : true ; au plus 6 h et 2 rondes). Passer false pour désactiver."},"request_id":{"type":"string","minLength":1,"maxLength":128},"machine_id":{"type":"string","minLength":1,"maxLength":256,"description":"Machine de destination optionnelle. Omettre par défaut pour laisser Bridget basculer automatiquement vers la machine en ligne ayant la meilleure marge de quota et traduire le dépôt via son mapping (ne pas figer la machine locale par réflexe). Ne renseigner machine_id que si la tâche exige matériellement un hôte précis (ex. GPU ou navigateur local). Vérifier les prérequis propres au projet : données externes, accès SSH et outils ne sont pas garantis par le placement du dépôt. Le champ cwd reste toujours le dossier source sur la machine du parent."},"project_id":project_mapping_schema,"engine":{"type":"string","minLength":1,"maxLength":256},"connection_id":{"type":"string","minLength":1,"maxLength":256},"model":{"type":"string","minLength":1,"maxLength":256},"effort":{"type":"string","minLength":1,"maxLength":256,"description":"Optionnel. Doit figurer dans supported_efforts du modèle choisi dans bridget_capabilities (par exemple omis sur antigravity qui le refuse, supporté sur codex et claude ; défaut du profil appliqué si omis)."},"workload":{"type":"string","enum":["general","compilation"],"default":"general"},"expected_base_commit":{"type":"string","minLength":40,"maxLength":40,"pattern":"^[0-9a-fA-F]{40}$","description":"Obligatoire dans un dépôt Git et pour compilation/worktree. Omission permise seulement hors Git en general/shared. SHA source complet : exactement 40 caractères hexadécimaux (SHA-1), jamais un nom de branche. En shared : HEAD source ; en worktree : commit résolu de workspace.base_ref (HEAD si absent)."},"task":{"type":"string","minLength":1,"maxLength":65536},"cwd":{"type":"string","minLength":1,"description":"Chemin absolu du dossier source sur la machine du parent appelant. Même avec machine_id distant, ne pas fournir le chemin de destination ; Bridget traduit le chemin via le mapping du projet."},"posture":{"type":"string","enum":["discovery","development"],"description":"Omettre pour hériter des droits attestés du parent. discovery réduit à la lecture seule ; avec Claude/GLM, seuls Read, Glob et Grep sont permis, sans WebSearch, WebFetch ni Bash. Aucun navigateur ni outil de développement web : ne convient ni à une recherche web ni à la visite d’un site. Changer de machine ne lève pas cette limite. development reste borné par les droits du parent."},"context":{"type":"string","enum":["neutral"],"description":"Lecteur neutre : le modèle reçoit seulement task, sans consignes, mémoire, dossier, outil ni nom du demandeur. Exige posture=discovery et Claude, sans brief ; mettre dans task tout ce qu’il doit lire. Claude y ajoute l’adresse de son compte. Omettre pour une mission ordinaire."},"reply_timeout":{"type":"integer","minimum":60,"maximum":bridget_transport::protocol::MAX_EXACT_DURATION_SECS,"description":"Sans durée imposée par défaut, dans la limite du parent. Pour limiter chaque ronde, indiquez sa durée en secondes à compter de la remise, par exemple 14400 (4 h). Seule une nouvelle ronde renouvelle la durée, jamais un rejeu. Les délais wait_timeout et keep_alive_secs restent indépendants."},"workspace":workspace_schema,"child_requests":{"type":"string","enum":["deny","forward"]},"keep_alive_secs":{"type":"integer","minimum":60,"maximum":7200,"description":"Durée de garde après la remise du résultat, entre 60 et 7200 secondes (2 h) ; absent : aucune garde. La garde conserve une place de flotte ; un ACK ne la libère pas. reply_timeout ne prolonge pas cette garde. Chaque tâche est bornée à huit rondes, première mission comprise ; consulter round_limit et rounds_remaining."},"brief":brief_schema,"urgent":{"type":"boolean"},"deliverable":{"type":"string","minLength":1,"maxLength":128},"roadmap_ref":roadmap_ref_schema},"required":["request_id","task","cwd"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"destructiveHint":true,"idempotentHint":true,"openWorldHint":true}}),
        json!({"name":"bridget_task_repair_workspace","description":"Répare explicitement le dossier déplacé de sa même tâche distante, après résultat remis. Conserver request_id sur rejeu identique. Aucun tour métier créé. Les pairs ou adaptations non qualifiés refusent sans forçage.","inputSchema":{"type":"object","properties":{"task_id":{"type":"string","minLength":1},"request_id":{"type":"string","minLength":1,"maxLength":128},"target_cwd":{"type":"string","minLength":1,"maxLength":4096},"expected_head":{"type":"string","pattern":"^[0-9a-fA-F]{40}$","minLength":40,"maxLength":40}},"required":["task_id","request_id","target_cwd","expected_head"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"destructiveHint":true,"idempotentHint":true,"openWorldHint":true}}),
        json!({"name":"bridget_task_continue","description":"Ouvre une nouvelle ronde sur son enfant encore gardé, après la remise du résultat. Prévoir keep_alive_secs dès l’admission si une suite est nécessaire ; une tâche déjà terminée sans garde ne peut plus continuer. Un SHA cité dans task ou brief n’est ni importé ni synchronisé : rendre les objets et données autorisés disponibles avant la ronde, sans déplacer silencieusement son dossier. Employer une nouvelle request_id à chaque ronde et la conserver sur retry identique. Le brief est déclaré par le parent ; sources_not_verified : aucune source citée n'est vérifiée. Le journal peut être lu plus largement que l'enfant ; aucun secret dans le brief. Corps du dossier ≤ 16 Kio, refusé plutôt que tronqué. Dans brief.references, chaque objet exige kind et label ; kind=file exige aussi host et path absolu.","inputSchema":{"type":"object","properties":{"task_id":{"type":"string","minLength":1},"request_id":{"type":"string","minLength":1,"maxLength":128},"task":{"type":"string","minLength":1,"maxLength":65536},"brief":brief_schema},"required":["task_id","request_id","task"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"destructiveHint":false,"idempotentHint":true,"openWorldHint":true}}),
        json!({"name":"bridget_task_respond","description":"Répond à une question de son enfant avec l'identifiant lu dans le statut ou l'avis. Les approbations appartiennent à l'humain. Aucun secret dans la réponse.","inputSchema":{"type":"object","properties":{"task_id":{"type":"string","minLength":1},"request_id":{"type":"string","minLength":1},"decision":{"type":"string","enum":["accept","decline","cancel"]},"answer":{"type":"object","description":"Pour accept uniquement : chaque identifiant de question porte un tableau de chaînes, 8 Kio au plus."}},"required":["task_id","request_id","decision"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"destructiveHint":false,"idempotentHint":true,"openWorldHint":true}}),
        json!({"name":"bridget_task_status","description":"Lit l'état durable et le résultat stable de sa mission native. service_tier indique le niveau admis si précisé, sans attester la vitesse fournie. Une fin de tour ne vaut pas résultat disponible tant que les enfants travaillent.","inputSchema":{"type":"object","properties":{"task_id":{"type":"string"}},"required":["task_id"],"additionalProperties":false},"annotations":{"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true}}),
        json!({"name":"bridget_task_wait","description":"Attend le résultat d'une ou plusieurs de ses tâches natives, sans polling ni modification de la remise. Une expiration n'annule aucun enfant. Le message de résultat peut arriver après ce retour.","inputSchema":{"type":"object","properties":{"task_ids":{"type":"array","minItems":1,"maxItems":16,"uniqueItems":true,"items":{"type":"string","minLength":1}},"wait_timeout":{"type":"integer","minimum":1,"maximum":WAIT_TIMEOUT_MAX_SECS,"default":WAIT_TIMEOUT_DEFAULT_SECS,"description":"Durée maximale d'attente en secondes (défaut 600, max 3600). Choisir une valeur inférieure au délai d'appel outil du client MCP (ex. 120 s sur un client borné à 180 s) ; une marge de retour de 5 s (>= 60 s) à 10 s (>= 120 s) est appliquée pour éviter une coupure RPC à la frontière."}},"required":["task_ids"],"additionalProperties":false},"annotations":{"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true}}),
        json!({"name":"bridget_task_ack","description":"Déclare avoir lu le résultat ou l'échec de ses tâches natives et annule les avis asynchrones encore en attente (native-result-*, native-failure-*) pour éviter tout doublon en fin de tour. Ne modifie ni nettoyage ni rétention. Tout le groupe est refusé sans ACK partiel si une tâche n’est pas prête ; le refus identifie ses task_id, ronde et état après contrôle de propriété du groupe. Facultatif : quality (bon, moyen ou mauvais) note le travail rendu, avec quality_reason en une phrase ; la note s’applique à toutes les tâches listées, remplace une note antérieure et sert à mieux choisir les prochains modèles. Une tâche déjà acquittée peut encore être notée.","inputSchema":{"type":"object","properties":{"task_ids":{"type":"array","minItems":1,"maxItems":16,"uniqueItems":true,"items":{"type":"string","minLength":1}},"quality":{"type":"string","enum":["bon","moyen","mauvais"],"description":"Facultatif : ton avis sur le travail rendu."},"quality_reason":{"type":"string","minLength":1,"maxLength":280,"description":"Facultatif, seulement avec quality : raison courte (au plus 280 octets UTF-8)."}},"required":["task_ids"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"destructiveHint":false,"idempotentHint":true}}),
        json!({"name":"bridget_task_cancel","description":"Annule sa mission native et sa descendance ; aucune mission d'un autre parent n'est accessible, sauf à un conseiller nommé par l'utilisateur, dans sa portée (task_id accepte alors l'identifiant de l'agent).","inputSchema":{"type":"object","properties":{"task_id":{"type":"string"}},"required":["task_id"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"destructiveHint":true,"idempotentHint":true}}),
        json!({"name":"bridget_delegate_graph","description":"Enchaîne des missions A->B+C avec dépendances, sans ronde de garde. Choix : une seule mission = bridget_auto_delegate ; même consigne sur une liste de 2 à 1 000 éléments semblables (fichiers, écrans, monuments) = UNE étape avec map {items, max_concurrency 1-64}, jamais une étape ni un graphe par élément, puis une étape git_join_only qui fusionne les branches sans jeton. Déclarez 1 à 256 étapes DAG (step_id, depends_on, when/when_outcomes pour replis, model_tier light|standard|frontier, blackboard_reads/blackboard_writes pour partager des clés JSON compactes, delegation au format bridget_auto_delegate), un budget dur optionnel (max_total_rounds jusqu'à 4 096, max_frontier_rounds jusqu'à 2 048, max_duration_secs), convergence (verify, gate 0 jeton, escalation, different_provider) et on_complete_handoff (passation automatique vers un spécialiste par role_id).","inputSchema":{"type":"object","properties":{"request_id":{"type":"string","minLength":1,"maxLength":128},"title":{"type":"string","minLength":1,"maxLength":256},"on_failure":{"type":"string","enum":["stop_dependents","cancel_graph"],"default":"stop_dependents","description":"stop_dependents (défaut, requis avec branches de repli) saute les étapes dépendantes et laisse finir branches indépendantes ou replis ; cancel_graph annule tout le graphe dès le premier échec."},"notify_policy":{"type":"string","enum":["on_graph_done_or_failure","each_step"],"default":"on_graph_done_or_failure","description":"on_graph_done_or_failure (défaut) réveille le parent une seule fois en fin de graphe ; each_step conserve aussi chaque avis intermédiaire."},"budget":{"type":"object","description":"Budget dur optionnel du graphe : max_total_rounds (1..=4096), max_frontier_rounds (0..=2048), max_duration_secs (au moins 30 secondes, sans plafond de temps par défaut).","properties":{"max_total_rounds":{"type":"integer","minimum":1,"maximum":MAX_GRAPH_BUDGET_ROUNDS},"max_frontier_rounds":{"type":"integer","minimum":0,"maximum":MAX_GRAPH_BUDGET_FRONTIER_ROUNDS},"max_duration_secs":{"type":"integer","minimum":30,"maximum":MAX_GRAPH_BUDGET_DURATION_SECS}},"additionalProperties":false},"on_complete_handoff":{"type":"object","description":"Passation automatique en fin de graphe vers un spécialiste persistant résolu par role_id.","properties":{"role_id":{"type":"string","minLength":1,"maxLength":128},"project_id":project_mapping_schema,"message":{"type":"string","minLength":1,"maxLength":4096},"include_blackboard":{"type":"boolean","default":true},"include_commits":{"type":"boolean","default":true},"on_states":{"type":"array","minItems":1,"maxItems":4,"items":{"type":"string","enum":["completed","partial_failure","failed","cancelled"]}}},"required":["role_id"],"additionalProperties":false},"roadmap_ref":roadmap_ref_schema,"steps":{"type":"array","minItems":1,"maxItems":256,"items":graph_step_schema}},"required":["request_id","steps"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"destructiveHint":true,"idempotentHint":true,"openWorldHint":true}}),
        json!({"name":"bridget_graph_status","description":"Lit depuis le fil propriétaire l'état du graphe par graph_id complet ou référence @G reçue. Un pair peut demander ce statut au propriétaire. Sans effet ni polling obligatoire.","inputSchema":{"type":"object","properties":{"graph_id":{"type":"string","minLength":1,"maxLength":128}},"required":["graph_id"],"additionalProperties":false},"annotations":{"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true}}),
        json!({"name":"bridget_graph_cancel","description":"Annule un graphe de missions Bridget. Stoppe les étapes actives et annule celles en attente.","inputSchema":{"type":"object","properties":{"graph_id":{"type":"string","minLength":1,"maxLength":128}},"required":["graph_id"],"additionalProperties":false},"annotations":{"readOnlyHint":false,"destructiveHint":true,"idempotentHint":true}}),
    ];
    for tool in &mut definitions {
        if matches!(
            tool["name"].as_str(),
            Some("bridget_delegate" | "bridget_auto_delegate")
        ) {
            let properties = &mut tool["inputSchema"]["properties"];
            properties["resume_task_id"] = json!({"type":"string","format":"uuid","description":"Nouvelle mission dans la conversation d'une tâche close du même propriétaire, après arrêt confirmé. Même machine, compte, moteur, modèle et dossier. En worktree, expected_base_commit désigne le HEAD actuel du parent, même avec base_ref. Lire session_resumed dans le statut."});
        }
        if tool["name"] == "bridget_auto_delegate" {
            tool["inputSchema"]["properties"]["tier"] = tier_schema.clone();
            tool["inputSchema"]["properties"]["tier_reason"] = tier_reason_schema.clone();
            tool["inputSchema"]["properties"]["pin"] = pin_schema.clone();
            tool["inputSchema"]["properties"]["resume_on_limit"] = json!({
                "type":"boolean","default":false,
                "description":"Attendre puis reprendre automatiquement après une limite de quota attestée (défaut : false ; passer true explicitement pour autoriser l'attente au lieu de la politique de bascule/proposition)."
            });
            if crate::provider_catalogue::MODEL_OPTIONS_LAUNCH_ENABLED {
                tool["inputSchema"]["properties"]["service_tier"] = json!({
                    "type":"string","minLength":1,"maxLength":256,
                    "description":"Niveau de service explicite du modèle, annoncé sur cette connexion et autorisé par son profil. Aucun défaut ni remplacement automatique ; peut consommer davantage de quota ou de crédits."});
            }
            let mut sha_workspaces = vec!["worktree"];
            if crate::workspace_git::COMMIT_VIEW_LAUNCH_ENABLED {
                tool["inputSchema"]["properties"]["workspace"]["oneOf"].as_array_mut().unwrap().push(json!({
                    "type":"object","properties":{"strategy":{"const":"commit_view",
                        "description":"Vue partielle du commit exact, en lecture seule sans conflit workspace_busy avec un worktree actif. Seul strategy est autorisé. Fournir posture=discovery et expected_base_commit. Aucun dépôt Git dans la vue ; les fichiers omis se lisent par bridget_read_commit_file."}},
                    "required":["strategy"],"additionalProperties":false}));
                sha_workspaces.push("commit_view");
                tool["inputSchema"]["properties"]["expected_base_commit"]["description"] = json!(
                    "SHA source complet de 40 caractères hexadécimaux. Obligatoire en Git, worktree, commit_view ou compilation. En commit_view, lire ce commit exact même si HEAD a avancé ; ne pas fournir base_ref ou branch."
                );
            }
            tool["inputSchema"]["allOf"] = json!([{
                "if":{"anyOf":[
                    {"required":["workload"],"properties":{"workload":{"const":"compilation"}}},
                    {"required":["workspace"],"properties":{"workspace":{"required":["strategy"],"properties":{"strategy":{"enum":sha_workspaces}}}}}
                ]},
                "then":{"required":["expected_base_commit"]}
            }]);
            if crate::workspace_git::COMMIT_VIEW_LAUNCH_ENABLED {
                tool["inputSchema"]["allOf"].as_array_mut().unwrap().push(json!({
                    "if":{"required":["workspace"],"properties":{"workspace":{
                        "required":["strategy"],"properties":{"strategy":{"const":"commit_view"}}}}},
                    "then":{"required":["posture"],"properties":{"posture":{"const":"discovery"}}}}));
            }
        } else if tool["name"] == "bridget_delegate_graph" {
            tool["inputSchema"]["properties"]["on_approve_land"] = land_policy_schema.clone();
        }
    }
    let automatic = definitions
        .iter()
        .find(|d| d["name"] == "bridget_auto_delegate")
        .map(|d| d["inputSchema"].clone());
    if let Some(automatic) = automatic
        && let Some(tool) = definitions
            .iter_mut()
            .find(|d| d["name"] == "bridget_specialists")
        && let Some(branches) = tool["inputSchema"]["oneOf"].as_array_mut()
    {
        branches.push(json!({"type":"object","properties":{"version":{"const":1},"action":{"const":"request_temporary"},
                    "request_id":{"type":"string","minLength":1,"maxLength":128},"profile_id":{"type":"string"},
                    "profile_revision":{"type":"integer","minimum":1},"delegation":automatic},
                    "required":["version","action","request_id","profile_id","profile_revision","delegation"],"additionalProperties":false}));
    }
    definitions
}

pub(crate) fn execute(
    identity: &ResolvedIdentity,
    name: &str,
    args: &Value,
    socket: &Path,
) -> Result<Value, ClientError> {
    execute_with_proof(
        identity,
        name,
        args,
        socket,
        crate::t3code_mcp::private_proof(),
    )
}

pub(crate) fn read_preserved_task_journal(
    identity: &ResolvedIdentity,
    target: &str,
    from_seq: Option<u64>,
    tail: Option<u32>,
    socket: &Path,
) -> Result<crate::attach::JournalExcerpt, ClientError> {
    let mut map = serde_json::Map::new();
    map.insert("target".into(), json!(target));
    if let Some(seq) = from_seq {
        map.insert("from_seq".into(), json!(seq));
    }
    if let Some(limit) = tail {
        map.insert("tail".into(), json!(limit));
    }
    let result = execute(
        identity,
        "bridget_task_journal",
        &Value::Object(map),
        socket,
    )?;
    if result.get("status").and_then(Value::as_str) == Some("refused") {
        let code = result
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or("journal_unavailable");
        return Err(ClientError::Technical {
            code: "journal_unavailable",
            message: format!("journal conservé indisponible ({code})"),
        });
    }
    serde_json::from_value::<crate::attach::JournalExcerpt>(result).map_err(|e| {
        ClientError::Technical {
            code: "journal_unavailable",
            message: format!("réponse journal conservé invalide : {e}"),
        }
    })
}

/// Aplatit le conteneur optionnel `payload` exposé par le schéma MCP compact de
/// `bridget_specialists` (<= 5 propriétés pour rester sous le plafond Antigravity ACP)
/// vers la racine attendue par le routeur et le contrôle `allowed`, sans jamais contourner
/// la liste blanche ni autoriser un champ dupliqué contradictoire.
fn normalize_specialists_args(args: &Value) -> Result<Value, ClientError> {
    let Some(map) = args.as_object() else {
        return Err(ClientError::InvalidParams("arguments objet requis".into()));
    };
    let Some(payload) = map.get("payload") else {
        return Ok(args.clone());
    };
    let mut merged = map.clone();
    merged.remove("payload");
    match payload {
        Value::Null => Ok(Value::Object(merged)),
        Value::Object(inner) => {
            for (k, v) in inner {
                if k == "payload" {
                    return Err(ClientError::InvalidParams(
                        "Corrigez payload : un objet payload imbriqué est interdit pour bridget_specialists. Placez directement les champs de l'action dans payload (ex. request_id, expected_revision, roles). Cet appel n'a pas été envoyé.".into(),
                    ));
                }
                if let Some(existing) = merged.get(k)
                    && existing != v
                {
                    let label = if !k.is_empty()
                        && k.len() <= 64
                        && k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                    {
                        format!("`{k}`")
                    } else {
                        "(champ non affiché)".into()
                    };
                    return Err(ClientError::InvalidParams(format!(
                        "Corrigez le champ dupliqué {label} présent à la fois à la racine et dans payload pour bridget_specialists avec des valeurs différentes. Cet appel n'a pas été envoyé."
                    )));
                }
                merged.insert(k.clone(), v.clone());
            }
            Ok(Value::Object(merged))
        }
        _ => Err(ClientError::InvalidParams(
            "Corrigez payload : attendu un objet JSON contenant les champs supplémentaires de l'action bridget_specialists (ex. request_id, expected_revision, roles, project_id, query, cursor, limit). Cet appel n'a pas été envoyé.".into(),
        )),
    }
}

fn execute_with_proof(
    identity: &ResolvedIdentity,
    name: &str,
    args: &Value,
    socket: &Path,
    proof: Option<bridget_transport::protocol::NativePermissionProof>,
) -> Result<Value, ClientError> {
    let effective_args = if name == "bridget_specialists" {
        normalize_specialists_args(args)?
    } else {
        args.clone()
    };
    let args = &effective_args;
    let object = args
        .as_object()
        .ok_or_else(|| ClientError::InvalidParams("arguments objet requis".into()))?;
    if name == "bridget_auto_delegate" && object.contains_key("agent_type") {
        return Err(ClientError::InvalidParams(
            "agent_type est interdit dans bridget_auto_delegate. Omettez ce champ ; utilisez engine pour le moteur (par exemple codex), et connection_id seulement pour une connexion précise du catalogue. La machine reste machine_id. Refus de forme avant connexion : cet appel n’a pas été envoyé. Si une demande antérieure a pu être enregistrée avec cette request_id, vérifiez son sort avant de corriger ses paramètres.".into()));
    }
    if name == "bridget_auto_delegate"
        && object.contains_key("service_tier")
        && !crate::provider_catalogue::MODEL_OPTIONS_LAUNCH_ENABLED
    {
        return Err(ClientError::InvalidParams(
            "service_tier : le choix d'un niveau de service n'est pas encore activé. Faire terminer son activation par le responsable Bridget avant de le demander pour une mission. Cet appel n'a pas été envoyé ; conserver la clé et vérifier toute demande antérieure avant un nouvel essai. Les autres travaux autorisés suivent leur propre état.".into()));
    }
    let allowed: &[&str] = match name {
        "bridget_specialists" => specialists_allowed_fields(),
        "bridget_capabilities" => &["machine_id", "engine", "compact"],
        "bridget_delegate" => &[
            "request_id",
            "machine_id",
            "project_id",
            "agent_type",
            "model",
            "effort",
            "task",
            "cwd",
            "posture",
            "context",
            "reply_timeout",
            "workspace",
            "child_requests",
            "keep_alive_secs",
            "resume_task_id",
            "brief",
            "fallback",
            "resume_on_limit",
            "quota_fallback_authorized",
        ],
        "bridget_auto_delegate" => &[
            "request_id",
            "desktop_work",
            "quota_fallback_authorized",
            "resume_on_limit",
            "machine_id",
            "project_id",
            "engine",
            "connection_id",
            "model",
            "effort",
            "service_tier",
            "workload",
            "expected_base_commit",
            "task",
            "cwd",
            "posture",
            "context",
            "reply_timeout",
            "workspace",
            "child_requests",
            "keep_alive_secs",
            "resume_task_id",
            "brief",
            "urgent",
            "deliverable",
            "roadmap_ref",
            "tier",
            "tier_reason",
            "pin",
        ],
        "bridget_read_commit_file" => &["task_id", "path"],
        "bridget_refresh_models" => &["machine_id"],
        "bridget_task_repair_workspace" => {
            &["task_id", "request_id", "target_cwd", "expected_head"]
        }
        "bridget_task_continue" => &[
            "task_id",
            "request_id",
            "task",
            "brief",
            "desktop_default_request",
        ],
        "bridget_task_respond" => &["task_id", "request_id", "decision", "answer"],
        "bridget_task_status" | "bridget_task_cancel" => &["task_id"],
        "bridget_task_journal" => &["target", "from_seq", "tail"],
        "bridget_delegate_graph" => &[
            "request_id",
            "title",
            "on_failure",
            "notify_policy",
            "budget",
            "on_complete_handoff",
            "roadmap_ref",
            "on_approve_land",
            "steps",
        ],
        "bridget_graph_status" | "bridget_graph_cancel" => &["graph_id"],
        "bridget_admission_cancel" => &["request_id"],
        "bridget_task_wait" => &["task_ids", "wait_timeout"],
        "bridget_task_ack" => &["task_ids", "quality", "quality_reason"],
        _ => return Err(ClientError::InvalidParams("outil natif inconnu".into())),
    };
    if let Some(key) = object.keys().find(|key| !allowed.contains(&key.as_str())) {
        // Nom technique borné uniquement, jamais la valeur ni un contenu libre.
        let field = if !key.is_empty()
            && key.len() <= 64
            && key
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        {
            format!("`{key}`")
        } else {
            "(nom non affiché : attendu un identifiant technique de 1 à 64 caractères)".into()
        };
        return Err(ClientError::InvalidParams(format!(
            "Corrigez le champ inconnu {field} pour {name}. Champs acceptés par ce client : {}. Cet appel n'a pas été envoyé. Conservez la clé et l'enveloppe ; vérifiez le sort de toute demande antérieure avant de modifier ses paramètres. Si le schéma chargé annonce ce champ, faites vérifier la version du client et son schéma par le mainteneur Bridget. Les autres travaux autorisés suivent leur propre état.",
            allowed.join(", ")
        )));
    }
    let string = |key: &str| -> Result<String, ClientError> {
        args.get(key)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .ok_or_else(|| {
                ClientError::InvalidParams(format!("{key} doit être une chaîne non vide"))
            })
    };
    if crate::workspace_git::COMMIT_VIEW_LAUNCH_ENABLED
        && args.pointer("/workspace/strategy").and_then(Value::as_str) == Some("commit_view")
        && (name != "bridget_auto_delegate"
            || args.get("expected_base_commit").is_none()
            || args.get("posture").and_then(Value::as_str) != Some("discovery"))
    {
        return Err(ClientError::InvalidParams(
            "Une vue de commit exige bridget_auto_delegate, posture=discovery et expected_base_commit avec le SHA exact. Cet appel n'a pas été envoyé. Conservez la clé et vérifiez toute tâche ou reçu antérieur avant de modifier les paramètres ; aucun remplacement d'issue inconnue.".into()));
    }
    let mut request = match name {
        "bridget_specialists" => {
            let request:bridget_transport::specialists::SpecialistRequest=serde_json::from_value(args.clone())
                .map_err(|_|ClientError::InvalidParams(specialists_invalid_params_guidance(args)))?;
            if let bridget_transport::specialists::SpecialistRequest::RequestRole{distribution:Some(mode),specialist_agent_id,..}=&request
                && mode.requires_recipient()!=specialist_agent_id.is_some(){
                return Err(ClientError::InvalidParams("Pour écrire à une personne, choisissez person et précisez specialist_agent_id. Pour une fonction, un groupe ou un service, omettez cet identifiant. Aucune demande transmise. Conservez votre clé.".into()))
            }
            NativeDelegationRequest::Specialists{request}
        },
        "bridget_read_commit_file"=>{
            let path=string("path")?;
            if !bridget_transport::protocol::commit_view_file_path(&path) {
                return Err(ClientError::InvalidParams("path doit être un chemin de fichier relatif exact de la carte du commit, sans préfixe absolu, ../, ./ ou séparateur inverse. Cet appel n'a pas été envoyé ; conserver toute tâche et opération déjà connue.".into()));
            }
            NativeDelegationRequest::ReadCommitFile{
                task_id:args.get("task_id").map(|_|string("task_id")).transpose()?,path}
        },
        "bridget_capabilities" => {
            if let Some(v) = args.get("machine_id")
                && !v.is_null()
                && v.as_str().is_none_or(|s| s.trim().is_empty() || s.len() > 256)
            {
                return Err(ClientError::InvalidParams(
                    "machine_id doit être une chaîne non vide (1..=256).".into(),
                ));
            }
            if let Some(v) = args.get("engine")
                && !v.is_null()
                && v.as_str().is_none_or(|s| s.trim().is_empty() || s.len() > 128)
            {
                return Err(ClientError::InvalidParams(
                    "engine doit être une chaîne non vide (1..=128).".into(),
                ));
            }
            if let Some(v) = args.get("compact")
                && !v.is_null()
                && !v.is_boolean()
            {
                return Err(ClientError::InvalidParams(
                    "compact doit être un booléen.".into(),
                ));
            }
            NativeDelegationRequest::Catalogue
        }
        "bridget_refresh_models" => NativeDelegationRequest::ProviderCatalogueV1 {refresh:true,machine_id:args.get("machine_id").map(|_|string("machine_id")).transpose()?},
        "bridget_delegate" => NativeDelegationRequest::Delegate {
            machine_id: args
                .get("machine_id")
                .map(|_| string("machine_id"))
                .transpose()?,
            project_id: args
                .get("project_id")
                .map(|_| string("project_id"))
                .transpose()?,
            // O(1) : au plus trois candidats, sans résolution ni gain de droits.
            quota_fallback_authorized: args.get("quota_fallback_authorized").map(|v|v.as_bool().ok_or_else(||ClientError::InvalidParams("quota_fallback_authorized exige un booléen après accord humain explicite.".into()))).transpose()?,
            resume_on_limit: match args.get("resume_on_limit") {
                None => None,
                Some(Value::Bool(value)) => Some(*value),
                _ => {
                    return Err(ClientError::InvalidParams(
                        "resume_on_limit doit être un booléen".into(),
                    ));
                }
            },
            fallback: match args.get("fallback") {
                None => Vec::new(),
                Some(Value::Array(values)) if (1..=3).contains(&values.len()) => {
                    let candidates: Vec<FallbackTarget> =
                        serde_json::from_value(Value::Array(values.clone()))
                            .map_err(|_| ClientError::InvalidParams("fallback invalide".into()))?;
                    let requested_type = string("agent_type")?;
                    let requested_model = string("model")?;
                    let requested_effort = args.get("effort").and_then(Value::as_str);
                    for (index, candidate) in candidates.iter().enumerate() {
                        if candidate.agent_type.trim().is_empty()
                            || candidate.model.trim().is_empty()
                            || candidate.agent_type.chars().any(char::is_control)
                            || candidate.model.chars().any(char::is_control)
                            || candidate.effort.as_ref().is_some_and(|value| {
                                value.trim().is_empty() || value.chars().any(char::is_control)
                            })
                            || values[index]
                                .get("effort")
                                .is_some_and(|value| !value.is_string())
                            || candidates[..index].contains(candidate)
                            || (candidate.agent_type == requested_type
                                && candidate.model == requested_model
                                && candidate.effort.as_deref() == requested_effort)
                        {
                            return Err(ClientError::InvalidParams("fallback invalide".into()));
                        }
                    }
                    candidates
                }
                _ => return Err(ClientError::InvalidParams("fallback invalide".into())),
            },
            request_id: string("request_id")?,
            agent_type: string("agent_type")?,
            model: string("model")?,
            effort: match args.get("effort") {
                None | Some(Value::Null) => None,
                Some(Value::String(value)) if !value.is_empty() => Some(value.clone()),
                _ => return Err(ClientError::InvalidParams("effort invalide".into())),
            },
            task: string("task")?,
            cwd: string("cwd")?,
            posture: match args.get("posture") {
                None => None,
                Some(Value::String(value)) if value == "discovery" => Some(SpawnPosture::Discovery),
                Some(Value::String(value)) if value == "development" => {
                    Some(SpawnPosture::Development)
                }
                _ => return Err(ClientError::InvalidParams("posture invalide".into())),
            },
            context: parse_mission_context(args)?,
            reply_timeout: match args.get("reply_timeout") {
                None | Some(Value::Null) => None,
                Some(Value::Number(value)) if value.is_u64() => value.as_u64(),
                _ => return Err(ClientError::InvalidParams("reply_timeout invalide".into())),
            },
            child_requests: match args.get("child_requests") {
                None => None,
                Some(Value::String(mode)) if matches!(mode.as_str(), "deny" | "forward") => {
                    Some(mode.clone())
                }
                _ => return Err(ClientError::InvalidParams("child_requests invalide".into())),
            },
            workspace: args.get("workspace").map(parse_workspace).transpose()?,
            resume_task_id: args.get("resume_task_id").map(|_| string("resume_task_id")).transpose()?,
            keep_alive_secs: match args.get("keep_alive_secs") {
                None => None,
                Some(Value::Number(value)) if value.is_u64() => value.as_u64(),
                _ => {
                    return Err(ClientError::InvalidParams(
                        "keep_alive_secs invalide".into(),
                    ));
                }
            },
            brief: args.get("brief").map(parse_brief).transpose()?,
        },
        "bridget_auto_delegate" => NativeDelegationRequest::AutoDelegateV2(AutoDelegateV2 {
            desktop_work: args.get("desktop_work").map(|v|serde_json::from_value(v.clone()).map_err(|_| ClientError::InvalidParams("Vérifiez le profil et le fil du Bureau.".into()))).transpose()?,
            quota_fallback_authorized: args.get("quota_fallback_authorized").map(|v|v.as_bool().ok_or_else(||ClientError::InvalidParams("quota_fallback_authorized exige un booléen ; true seulement après accord humain explicite pour cette mission.".into()))).transpose()?,
            resume_on_limit: match args.get("resume_on_limit") {
                None => None,
                Some(Value::Bool(value)) => Some(*value),
                _ => {
                    return Err(ClientError::InvalidParams(
                        "resume_on_limit doit être un booléen".into(),
                    ));
                }
            },
            service_tier: args.get("service_tier").map(|_|string("service_tier")).transpose()?,
            request_id: string("request_id")?,
            machine_id: args
                .get("machine_id")
                .map(|_| string("machine_id"))
                .transpose()?,
            project_id: args
                .get("project_id")
                .map(|_| string("project_id"))
                .transpose()?,
            engine: args.get("engine").map(|_| string("engine")).transpose()?,
            connection_id: args
                .get("connection_id")
                .map(|_| string("connection_id"))
                .transpose()?,
            agent_type: None,
            model: args.get("model").map(|_| string("model")).transpose()?,
            effort: args.get("effort").map(|_| string("effort")).transpose()?,
            workload: match args.get("workload") {
                None => AutoDelegateWorkload::General,
                Some(Value::String(value)) if value == "general" => AutoDelegateWorkload::General,
                Some(Value::String(value)) if value == "compilation" => {
                    AutoDelegateWorkload::Compilation
                }
                _ => return Err(ClientError::InvalidParams("workload invalide".into())),
            },
            expected_base_commit: match args.get("expected_base_commit") {
                None => None,
                Some(_) => {
                    let value = string("expected_base_commit")?;
                    if value.len() != 40
                        || !value.bytes().all(|byte| byte.is_ascii_hexdigit())
                    {
                        return Err(ClientError::InvalidParams(
                            "expected_base_commit invalide : fournir un SHA Git complet de 40 caractères hexadécimaux (SHA-1), pas un SHA abrégé ni un nom de branche.".into(),
                        ));
                    }
                    Some(value)
                }
            },
            task: {
                let mut t_str = string("task")?;
                let parsed_t = match args.get("tier") {
                    None | Some(Value::Null) => None,
                    Some(v) => Some(parse_capability_class_field(v, "tier")?),
                };
                let tr = parse_tier_reason_opt(args.get("tier_reason"), "tier_reason")?;
                let parsed_pin = match args.get("pin") {
                    None | Some(Value::Null) => None,
                    Some(v) => Some(parse_delegation_pin(v, "pin")?),
                };
                let pr = parsed_pin.as_ref().map(|p| p.reason.as_str());
                enforce_tier_s_justification(
                    parsed_t == Some(bridget_transport::protocol::CapabilityClass::S),
                    tr.as_deref(),
                    pr,
                    "bridget_auto_delegate",
                    &mut t_str,
                )?;
                let req_machine = args
                    .get("machine_id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                enforce_class_s_model_confirmation(
                    args.get("model").and_then(Value::as_str),
                    parsed_pin.as_ref(),
                    parsed_t == Some(bridget_transport::protocol::CapabilityClass::S),
                    "bridget_auto_delegate",
                    &mut t_str,
                )?;
                enforce_machine_pin_justification(
                    req_machine,
                    parsed_pin.as_ref(),
                    "bridget_auto_delegate",
                    &mut t_str,
                )?;
                // Les justifications nomment la machine et le motif : un lecteur
                // neutre n'en reçoit rien. Elles restent vérifiées ci-dessus.
                if args.get("context").is_some() {
                    string("task")?
                } else {
                    t_str
                }
            },
            cwd: string("cwd")?,
            posture: match args.get("posture") {
                None => None,
                Some(Value::String(value)) if value == "discovery" => Some(SpawnPosture::Discovery),
                Some(Value::String(value)) if value == "development" => {
                    Some(SpawnPosture::Development)
                }
                _ => return Err(ClientError::InvalidParams("posture invalide".into())),
            },
            context: parse_mission_context(args)?,
            reply_timeout: match args.get("reply_timeout") {
                None => None,
                Some(Value::Number(value)) if value.is_u64() => value.as_u64(),
                _ => return Err(ClientError::InvalidParams("reply_timeout invalide".into())),
            },
            workspace: args.get("workspace").map(parse_workspace).transpose()?,
            resume_task_id: args.get("resume_task_id").map(|_| string("resume_task_id")).transpose()?,
            keep_alive_secs: match args.get("keep_alive_secs") {
                None => None,
                Some(Value::Number(value)) if value.is_u64() => value.as_u64(),
                _ => {
                    return Err(ClientError::InvalidParams(
                        "keep_alive_secs invalide".into(),
                    ));
                }
            },
            brief: args.get("brief").map(parse_brief).transpose()?,
            child_requests: match args.get("child_requests") {
                None => None,
                Some(Value::String(mode)) if matches!(mode.as_str(), "deny" | "forward") => {
                    Some(mode.clone())
                }
                _ => return Err(ClientError::InvalidParams("child_requests invalide".into())),
            },
            urgent: match args.get("urgent") {
                None => None,
                Some(Value::Bool(value)) => Some(*value),
                _ => return Err(ClientError::InvalidParams("urgent invalide".into())),
            },
            deliverable: args
                .get("deliverable")
                .map(|_| string("deliverable"))
                .transpose()?,
            roadmap_ref: match args.get("roadmap_ref") {
                None | Some(Value::Null) => None,
                Some(v) => Some(parse_roadmap_ref(v, "roadmap_ref")?),
            },
            tier: match args.get("tier") {
                None | Some(Value::Null) => None,
                Some(v) => Some(parse_capability_class_field(v, "tier")?),
            },
            pin: match args.get("pin") {
                None | Some(Value::Null) => None,
                Some(v) => Some(parse_delegation_pin(v, "pin")?),
            },
        }),
        "bridget_task_repair_workspace" => NativeDelegationRequest::RepairWorkspace {
            task_id: string("task_id")?,
            repair: bridget_transport::protocol::WorkspaceRepairRequestV1 {
                request_id: string("request_id")?,
                target_cwd: string("target_cwd")?,
                expected_head: string("expected_head")?,
            },
        },
        "bridget_task_continue" => NativeDelegationRequest::Continue {
            desktop_default_request: args.get("desktop_default_request").map(|_| string("desktop_default_request")).transpose()?,
            task_id: string("task_id")?,
            request_id: string("request_id")?,
            task: string("task")?,
            brief: args.get("brief").map(parse_brief).transpose()?,
        },
        "bridget_task_respond" => NativeDelegationRequest::Respond {
            task_id: string("task_id")?,
            request_id: string("request_id")?,
            decision: match args.get("decision").and_then(Value::as_str) {
                Some("accept") => ChildRequestDecision::Accept,
                Some("decline") => ChildRequestDecision::Decline,
                Some("cancel") => ChildRequestDecision::Cancel,
                _ => {
                    return Err(ClientError::Technical {
                        code: "native_delegation_refused",
                        message: "decision_not_offered".into(),
                    });
                }
            },
            answer: match args.get("answer") {
                None => None,
                Some(value)
                    if value.is_object()
                        && serde_json::to_vec(value).is_ok_and(|bytes| bytes.len() <= 8192) =>
                {
                    Some(value.clone())
                }
                _ => {
                    return Err(ClientError::Technical {
                        code: "native_delegation_refused",
                        message: "answer_invalid".into(),
                    });
                }
            },
        },
        "bridget_task_status" => NativeDelegationRequest::Status {
            task_id: string("task_id")?,
        },
        "bridget_task_journal" => NativeDelegationRequest::TaskJournal {
            target: string("target")?,
            from_seq: match args.get("from_seq") {
                None | Some(Value::Null) => None,
                Some(Value::Number(v)) if v.as_u64().is_some_and(|n| n >= 1) => v.as_u64(),
                _ => return Err(ClientError::InvalidParams("from_seq invalide".into())),
            },
            tail: match args.get("tail") {
                None | Some(Value::Null) => None,
                Some(Value::Number(v))
                    if v.as_u64().is_some_and(|n| (1..=200).contains(&n)) =>
                {
                    v.as_u64().and_then(|n| u32::try_from(n).ok())
                }
                _ => return Err(ClientError::InvalidParams("tail invalide".into())),
            },
        },
        "bridget_task_cancel" => NativeDelegationRequest::Cancel {
            task_id: string("task_id")?,
        },
        "bridget_admission_cancel" => NativeDelegationRequest::CancelAdmission {
            request_id: string("request_id")?,
        },
        "bridget_task_wait" => NativeDelegationRequest::Wait {
            task_ids: parse_task_ids(args)?,
            wait_timeout: Some(effective_mcp_wait_timeout(parse_wait_timeout(object)?)),
        },
        "bridget_task_ack" => {
            let (quality, quality_reason) = parse_task_quality(object)?;
            NativeDelegationRequest::Ack {
                task_ids: parse_task_ids(args)?,
                quality,
                quality_reason,
            }
        }
        "bridget_delegate_graph" => NativeDelegationRequest::DelegateGraph(parse_delegate_graph(args)?),
        "bridget_graph_status" => NativeDelegationRequest::GraphStatus {
            graph_id: string("graph_id")?,
        },
        "bridget_graph_cancel" => NativeDelegationRequest::GraphCancel {
            graph_id: string("graph_id")?,
        },
        _ => unreachable!(),
    };
    let source = match &request {
        NativeDelegationRequest::Delegate { resume_task_id, .. }
        | NativeDelegationRequest::AutoDelegateV2(AutoDelegateV2 { resume_task_id, .. }) => {
            resume_task_id.as_deref()
        }
        _ => None,
    };
    bridget_transport::protocol::validate_session_resume(source).map_err(|code| {
        ClientError::InvalidParams(format!(
            "{code} : renseignez resume_task_id avec l’identifiant de la mission close."
        ))
    })?;
    let wants_resume = source.is_some();
    // Worktree sans base_ref mais avec un commit attendu : partir de ce commit, comme
    // les graphes, au lieu de résoudre HEAD puis refuser expected_base_commit_mismatch
    // (inc-20261211-a4e51a89).
    if let NativeDelegationRequest::AutoDelegateV2(auto) = &mut request
        && let Some(WorkspaceRequest::Worktree { base_ref, .. }) = &mut auto.workspace
        && base_ref.is_none()
        && let Some(sha) = auto.expected_base_commit.as_deref()
        && sha.len() == 40
        && sha.bytes().all(|b| b.is_ascii_hexdigit())
    {
        *base_ref = Some(sha.to_string());
    }
    if let NativeDelegationRequest::RepairWorkspace { repair, .. } = &request {
        repair.validate().map_err(|_|ClientError::InvalidParams(
            "Réparation : request_id non vide, chemin absolu et SHA complet de 40 caractères requis.".into()))?;
    }
    if let NativeDelegationRequest::AutoDelegate(auto) = &request {
        let canonical = serde_json::to_vec(&request)
            .map_err(|_| ClientError::InvalidParams("auto_delegate invalide".into()))?;
        if auto.task.len() > 65_536
            || canonical.len() > crate::delegation::MAX_AUTO_ADMISSION_CANONICAL_BYTES
        {
            return Err(ClientError::InvalidParams(
                "auto_delegate hors limites".into(),
            ));
        }
    }
    if let NativeDelegationRequest::AutoDelegateV2(auto) = &request {
        let canonical = serde_json::to_vec(&request)
            .map_err(|_| ClientError::InvalidParams("auto_delegate_v2 invalide".into()))?;
        if auto.task.len() > 65_536
            || canonical.len() > crate::delegation::MAX_AUTO_ADMISSION_CANONICAL_BYTES
        {
            return Err(ClientError::InvalidParams(
                "auto_delegate_v2 hors limites".into(),
            ));
        }
    }
    if matches!(
        &request,
        NativeDelegationRequest::Wait { .. } | NativeDelegationRequest::Ack { .. }
    ) && !daemon_supports_wait(socket)
        .map_err(|e| pre_dispatch_failure(e, "lecture des capacités d’attente", args))?
    {
        return Err(ClientError::Technical {
            code: "native_delegation_refused",
            message: "wait_unsupported".into(),
        });
    }
    let mut connection = if let NativeDelegationRequest::Wait { wait_timeout, .. } = &request {
        let deadline = Instant::now()
            + Duration::from_secs(wait_timeout.unwrap_or(WAIT_TIMEOUT_DEFAULT_SECS) + 10);
        let mut connection = registered_connection_until(
            &identity.name,
            &identity.instance_id,
            socket,
            Instant::now() + Duration::from_secs(3),
        )
        .map_err(|e| pre_dispatch_failure(e, "raccordement de cette session", args))?;
        connection.set_deadline(deadline);
        connection
    } else {
        registered_connection(&identity.name, &identity.instance_id, socket)
            .map_err(|e| pre_dispatch_failure(e, "raccordement de cette session", args))?
    };
    if matches!(&request, NativeDelegationRequest::Specialists { .. }) {
        let cap = bridget_transport::protocol::ClientCapability::SpecialistsV1;
        match connection.exchange(&WrapperToDaemon::ClientHello{contract_version:bridget_transport::protocol::CLIENT_CONTRACT_VERSION,
            issuer_scope:crate::communication::issuer_scope("bridget-specialists-agent"),capabilities:vec![cap]})? {
            DaemonToWrapper::ClientWelcome{capabilities,..} if capabilities.contains(&cap)=>{},
            _=>return Err(ClientError::Technical{code:"specialists_capability_required",message:"Faire charger le client et le daemon specialists_v1. Cet appel n'a pas été transmis ; conserver toute demande antérieure.".into()}),
        }
    }
    let required_feature = match &request {
        NativeDelegationRequest::Continue {
            desktop_default_request: Some(_),
            ..
        } => Some((
            "desktop_duration_v1",
            "desktop_duration_upgrade_required : mettez à jour le service avant de reprendre ce fil. Aucune nouvelle demande transmise.",
        )),
        _ if wants_resume => Some((
            "session_resume_v1",
            "resume_route_unavailable : chargez un maître avec session_resume_v1 avant cette demande.",
        )),
        NativeDelegationRequest::CancelAdmission { .. } => Some((
            "admission_cancel_v1",
            "admission_cancel_master_upgrade_required",
        )),
        NativeDelegationRequest::ReadCommitFile { .. } => Some((
            "commit_view_files_v1",
            "commit_view_file_master_upgrade_required",
        )),
        NativeDelegationRequest::RepairWorkspace { .. } => Some((
            "task_workspace_repair_v1",
            "workspace_repair_master_upgrade_required",
        )),

        NativeDelegationRequest::Delegate {
            machine_id: Some(_),
            ..
        } => Some(("remote_worker_v1", "remote_worker_unsupported")),
        NativeDelegationRequest::AutoDelegate(_) => {
            Some(("auto_delegate_v1", "auto_delegate_unsupported"))
        }
        NativeDelegationRequest::AutoDelegateV2(auto) if auto.service_tier.is_some() => {
            Some(("auto_delegate_v2", "model_options_master_upgrade_required"))
        }
        NativeDelegationRequest::AutoDelegateV2(auto)
            if matches!(auto.workspace, Some(WorkspaceRequest::CommitView {})) =>
        {
            Some(("auto_delegate_v2", "commit_view_master_upgrade_required"))
        }
        NativeDelegationRequest::AutoDelegateV2(_) => {
            Some(("auto_delegate_v2", "auto_delegate_v2_unsupported"))
        }
        _ => None,
    };
    if let Some((feature, refusal)) = required_feature {
        let supported = match connection.exchange(&WrapperToDaemon::DaemonIdentityRequest)? {
            DaemonToWrapper::DaemonIdentityReport { features, .. } => {
                if matches!(&request, NativeDelegationRequest::AutoDelegateV2(auto) if auto.desktop_work.is_some())
                    && !features.iter().any(|f| f == "desktop_work_limits_v1")
                {
                    return Err(ClientError::Technical {code:"native_delegation_refused", message:"desktop_work_upgrade_required : mettez à jour le service pour vérifier les limites du fil. Aucune demande transmise.".into()});
                }
                if matches!(&request, NativeDelegationRequest::AutoDelegateV2(auto) if auto.reply_timeout == Some(0))
                    && !features.iter().any(|f| f == "desktop_duration_v1")
                {
                    return Err(ClientError::Technical {
                        code: "native_delegation_refused",
                        message: "desktop_duration_upgrade_required : mettez à jour le service avant de lancer un travail sans limite. Aucune demande transmise.".into(),
                    });
                }
                features.iter().any(|candidate| candidate == feature)
                    && (!wants_resume
                        || !matches!(&request, NativeDelegationRequest::AutoDelegateV2(_))
                        || features.iter().any(|feature| feature == "auto_delegate_v2"))
                    && (!wants_resume
                        || !matches!(
                            &request,
                            NativeDelegationRequest::Delegate {
                                machine_id: Some(_),
                                ..
                            }
                        )
                        || features.iter().any(|feature| feature == "remote_worker_v1"))
                    && (!matches!(&request,NativeDelegationRequest::AutoDelegateV2(auto)
                            if matches!(auto.workspace,Some(WorkspaceRequest::CommitView {})))
                        || features
                            .iter()
                            .any(|candidate| candidate == "worker_workspace_view_create_v1"))
                    && (!matches!(&request,NativeDelegationRequest::AutoDelegateV2(auto) if auto.service_tier.is_some())
                        || features
                            .iter()
                            .any(|candidate| candidate == "model_options_v1"))
            }
            other => return unexpected_response(other),
        };
        if !supported {
            return Err(ClientError::Technical {
                code: "native_delegation_refused",
                message: if refusal == "admission_cancel_master_upgrade_required" {
                    "admission_cancel_master_upgrade_required : Faire charger le parcours admission_cancel_v1 sur le maître. Cette commande n’a pas été transmise et n’a rien annulé. Conserver la clé et tout task_id connu ; ne pas rejouer l’admission pour l’annuler ni changer de canal ou d’identité. Les autres travaux autorisés suivent leur propre état.".into()
                } else if refusal == "commit_view_master_upgrade_required" {
                    "commit_view_master_upgrade_required : Le maître ne déclare pas le parcours de création des vues. Demandez au responsable Bridget de charger et qualifier ce parcours et son retour compatible. Cette demande n'a pas été transmise pour admission ; conservez la clé et toute tâche ou reçu antérieur avant un rejeu strict après résolution. Ne créez pas de worktree pour contourner ce refus. Les autres travaux autorisés suivent leur propre état.".into()
                } else if refusal == "model_options_master_upgrade_required" {
                    "model_options_master_upgrade_required : Le maître n'a pas confirmé les capacités d'admission et de choix d'options requises pour cette demande. Faire charger et qualifier ce parcours par le responsable Bridget. Cet appel n'a pas été transmis pour admission ; conserver la clé et tout reçu antérieur. Ne pas changer le modèle, le compte, le niveau ou les droits. Les autres travaux autorisés suivent leur propre état.".into()
                } else {
                    refusal.into()
                },
            });
        }
    }
    // Une admission peut préparer un dépôt ou un worktree. Le délai métier
    // de la mission reste distinct ; les lectures gardent leur budget court.
    let continuation = match &request {
        NativeDelegationRequest::Continue {
            task_id,
            request_id,
            ..
        } => Some((task_id.clone(), request_id.clone())),
        _ => None,
    };
    let commit_file = matches!(&request, NativeDelegationRequest::ReadCommitFile { .. });
    let admission = matches!(
        &request,
        NativeDelegationRequest::AutoDelegateV2(_)
            | NativeDelegationRequest::AutoDelegate(_)
            | NativeDelegationRequest::Delegate { .. }
            | NativeDelegationRequest::DelegateGraph(_)
            | NativeDelegationRequest::RepairWorkspace { .. }
    );
    if admission {
        connection.set_deadline(Instant::now() + Duration::from_secs(600));
    } else if commit_file {
        connection.set_deadline(
            Instant::now()
                + Duration::from_secs(125)
                + if proof.is_some() {
                    crate::t3code_mcp::ATTESTATION_MAX_BUDGET
                } else {
                    Duration::ZERO
                },
        );
    }
    let recover_request_id = match &request {
        NativeDelegationRequest::AutoDelegateV2(auto) => Some(auto.request_id.clone()),
        NativeDelegationRequest::Delegate { request_id, .. } => Some(request_id.clone()),
        _ => None,
    };
    let admission_key232 = recover_request_id.clone();
    let attestation_budget = if proof.is_some() {
        crate::t3code_mcp::ATTESTATION_MAX_BUDGET
    } else {
        Duration::ZERO
    };
    if !attestation_budget.is_zero() && !admission && !commit_file {
        let wait = match &request {
            NativeDelegationRequest::Wait { wait_timeout, .. } => {
                Duration::from_secs(wait_timeout.unwrap_or(WAIT_TIMEOUT_DEFAULT_SECS))
            }
            _ => Duration::ZERO,
        };
        connection.set_deadline(
            Instant::now()
                + crate::communication::client::DAEMON_BUDGET
                + attestation_budget
                + wait,
        );
    }
    if continuation.is_some() {
        // Sources d'origine (30 s), preuve worker (30 s), puis reçu durable.
        // Ajouter l'attestation sans étendre les budgets des lectures ordinaires.
        connection.set_deadline(
            Instant::now()
                + crate::communication::client::DAEMON_BUDGET
                + attestation_budget
                + Duration::from_secs(60),
        );
    }
    let mutation = !matches!(&request,NativeDelegationRequest::Specialists{request} if request.is_read())
        && !matches!(
            &request,
            NativeDelegationRequest::Catalogue
                | NativeDelegationRequest::RoutingCatalogueV1 { .. }
                | NativeDelegationRequest::ProviderCatalogueV1 { refresh: false, .. }
                | NativeDelegationRequest::CallerScope { .. }
                | NativeDelegationRequest::Status { .. }
                | NativeDelegationRequest::TaskJournal { .. }
                | NativeDelegationRequest::Wait { .. }
        );
    let message = match proof {
        Some(proof) => WrapperToDaemon::NativeDelegationT3 { request, proof },
        None => WrapperToDaemon::NativeDelegation { request },
    };
    let response = if let Some(request_id) = recover_request_id {
        let is_pending = |response: &DaemonToWrapper| {
            matches!(response, DaemonToWrapper::NativeDelegationResult { result }
                if result["status"] == "refused" && result["code"] == "admission_pending")
        };
        let exchange = |recovery_deadline| {
            if let Some(deadline) = recovery_deadline {
                connection = registered_connection_until(&identity.name, &identity.instance_id, socket, deadline)?;
            }
            // Même commande, même preuve et même clé. Le maître récupère son
            // reçu durable ; cette reprise ne crée pas une nouvelle mission.
            connection.send_then_wait(&message)
        };
        if attestation_budget.is_zero() {
            recover_admission_reply171(&request_id, is_pending, exchange)
        } else {
            recover_admission_with_budget171(&request_id, is_pending, exchange,
                crate::communication::client::DAEMON_BUDGET + attestation_budget)
        }
    } else if mutation {
        // Continue, Respond, Cancel et Ack peuvent avoir été appliqués avant
        // une coupure. Conserver cette incertitude sans les rejouer ici.
        connection.send_then_wait(&message)
    } else {
        let wait_started = Instant::now();
        let orig_wait_secs = extract_wait_timeout_from_message(&message);
        let mut response = connection.exchange(&message);
        if let Some(total_wait_secs) = orig_wait_secs {
            // Reprise transparente de bridget_task_wait en cas de bascule a chaud en plein
            // milieu d'une attente : on reconnecte et on attend exactement le temps restant.
            #[cfg(not(test))]
            const WAIT_RESUME_BACKOFFS: &[Duration] = &[
                Duration::from_millis(800),
                Duration::from_millis(1500),
                Duration::from_millis(2500),
                Duration::from_millis(3500),
                // Une relance du pont T3 réexpose les fils en ~10 s.
                Duration::from_millis(5000),
            ];
            #[cfg(test)]
            const WAIT_RESUME_BACKOFFS: &[Duration] = &[
                Duration::from_millis(10),
                Duration::from_millis(15),
            ];
            for delay in WAIT_RESUME_BACKOFFS {
                if !is_resumable_wait_disruption(&response) {
                    break;
                }
                let remaining =
                    Duration::from_secs(total_wait_secs).saturating_sub(wait_started.elapsed());
                if remaining < Duration::from_secs(2) {
                    break;
                }
                crate::mcp::sleep_interruptible_mcp(*delay)?;
                let remaining_after =
                    Duration::from_secs(total_wait_secs).saturating_sub(wait_started.elapsed());
                if remaining_after.as_secs() == 0 {
                    break;
                }
                let mut retry_conn = match registered_connection(
                    &identity.name,
                    &identity.instance_id,
                    socket,
                ) {
                    Ok(c) => c,
                    Err(ClientError::Technical {
                        code: "daemon_unreachable",
                        ..
                    }) => continue,
                    Err(ClientError::Technical {
                        code: "auxiliary_identity_unproven",
                        message: ref msg,
                    }) if msg.contains("primary_absent") || msg.contains("primary_not_live") => {
                        continue;
                    }
                    Err(err) => {
                        response = Err(pre_dispatch_failure(
                            err,
                            "raccordement de cette session",
                            args,
                        ));
                        break;
                    }
                };
                retry_conn.set_deadline(
                    Instant::now()
                        + crate::communication::client::DAEMON_BUDGET
                        + attestation_budget
                        + remaining_after,
                );
                let resumed_msg =
                    with_remaining_wait_timeout(&message, remaining_after.as_secs().max(1));
                response = retry_conn.exchange(&resumed_msg);
            }
        } else if matches!(&message, WrapperToDaemon::NativeDelegationT3 { .. }) {
            #[cfg(not(test))]
            const T3_READ_RELINK_BACKOFFS: &[Duration] = &[
                Duration::from_millis(400),
                Duration::from_millis(800),
                Duration::from_millis(1400),
                Duration::from_millis(2000),
                Duration::from_millis(2500),
                Duration::from_millis(3000),
            ];
            #[cfg(test)]
            const T3_READ_RELINK_BACKOFFS: &[Duration] = &[
                Duration::from_millis(10),
                Duration::from_millis(15),
                Duration::from_millis(20),
            ];
            for delay in T3_READ_RELINK_BACKOFFS {
                let transient_origin_relink = matches!(
                    &response,
                    Ok(DaemonToWrapper::NativeDelegationResult { result })
                        if result["status"] == "refused"
                            && result["code"] == "permission_attestation_unavailable"
                            && matches!(
                                result["detail"]["cause"].as_str(),
                                Some(
                                    "origin_binding_unavailable"
                                        | "origin_worker_unavailable"
                                        | "origin_proof_unavailable"
                                        | "origin_proof_busy"
                                        | "session_rebinding"
                                )
                            )
                );
                if !transient_origin_relink {
                    break;
                }
                crate::mcp::sleep_interruptible_mcp(*delay)?;
                let mut retry_conn = registered_connection(
                    &identity.name,
                    &identity.instance_id,
                    socket,
                )
                .map_err(|e| pre_dispatch_failure(e, "raccordement de cette session", args))?;
                if matches!(
                    &message,
                    WrapperToDaemon::NativeDelegationT3 {
                        request: NativeDelegationRequest::Specialists { .. },
                        ..
                    }
                ) {
                    let cap = bridget_transport::protocol::ClientCapability::SpecialistsV1;
                    match retry_conn.exchange(&WrapperToDaemon::ClientHello {
                        contract_version: bridget_transport::protocol::CLIENT_CONTRACT_VERSION,
                        issuer_scope: crate::communication::issuer_scope(
                            "bridget-specialists-agent",
                        ),
                        capabilities: vec![cap],
                    })? {
                        DaemonToWrapper::ClientWelcome { capabilities, .. }
                            if capabilities.contains(&cap) => {}
                        _ => break,
                    }
                }
                if commit_file {
                    retry_conn.set_deadline(
                        Instant::now() + Duration::from_secs(125) + attestation_budget,
                    );
                } else if let WrapperToDaemon::NativeDelegationT3 {
                    request: NativeDelegationRequest::Wait { wait_timeout, .. },
                    ..
                } = &message
                {
                    let wait =
                        Duration::from_secs(wait_timeout.unwrap_or(WAIT_TIMEOUT_DEFAULT_SECS));
                    retry_conn.set_deadline(
                        Instant::now()
                            + crate::communication::client::DAEMON_BUDGET
                            + attestation_budget
                            + wait,
                    );
                } else {
                    retry_conn.set_deadline(
                        Instant::now()
                            + crate::communication::client::DAEMON_BUDGET
                            + attestation_budget,
                    );
                }
                response = retry_conn.exchange(&message);
            }
        }
        response
    }.map_err(|error| match error {
        ClientError::Technical { code: code @ ("daemon_unreachable" | "outcome_unknown"), message } => {
            let recovery = if let Some((task_id, request_id)) = &continuation {
                format!("Consultez bridget_task_status avec task_id={task_id}. La continuation request_id={request_id} peut déjà être enregistrée et remise malgré la perte de réponse. Conservez cette tâche, cette clé et l’enveloppe ; ne renvoyez pas la consigne et ne créez pas de remplacement tant que le sort de la ronde reste inconnu. Ce refus concerne la réponse à cet appel, pas un arrêt attesté de la tâche. Les autres travaux autorisés suivent leur propre état. Si le statut reste inaccessible, demandez au responsable Bridget de vérifier le reçu de cette ronde.")
            } else if commit_file {
                "Coupure transitoire du démon (par exemple pendant une bascule de version). Attendez quelques secondes puis relancez le même appel bridget_read_commit_file avec le même chemin : cette lecture est idempotente et sans effet sur le dépôt. Si ce second essai réussit, aucun signalement Bridget n'est requis.".into()
            } else {
                "Attendez le retour du lien, puis consultez bridget_task_status avec le même task_id. Sans task_id, conservez request_id et tous les paramètres pour retrouver le sort de l’admission ; ne créez pas une autre demande tant que ce sort reste inconnu.".into()
            };
            ClientError::Technical { code, message: format!("{message} {recovery}") }
        },
        other => other,
    })?;
    match response {
        DaemonToWrapper::NativeDelegationResult { mut result } if result["status"] == "refused" => {
            admission_refusal_context232(&mut result, admission_key232.as_deref());
            let code_str = result["code"].as_str().unwrap_or("refused");
            let formatted_msg = match result.get("detail").filter(|value| !value.is_null()) {
                Some(detail) => format!("{code_str} {detail}"),
                None => match result
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    Some(msg) => {
                        let next = result
                            .get("next_action")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        match next {
                            Some(na) => format!("{code_str} : {msg} ({na})"),
                            None => format!("{code_str} : {msg}"),
                        }
                    }
                    None => code_str.to_string(),
                },
            };
            Err(ClientError::Technical {
                code: "native_delegation_refused",
                message: formatted_msg,
            })
        }
        DaemonToWrapper::NativeDelegationResult { mut result } => {
            if name == "bridget_capabilities" {
                result["features"]["resume_on_limit"] = json!(true);
                result["features"]["resume_max_wait_secs"] = json!(21600);
                result["features"]["resume_max_rounds"] = json!(2);
                // Conserve le booléen held attesté par le daemon et les métadonnées par type.
                result["queue"]["actions"] = json!(["list", "cancel", "reorder", "promote"]);
                result["guidance"] = json!({
                    "intents":["queue","steer","interrupt"],
                    "interrupt_cooldown_secs":30,"interrupt_cap_per_10min":3,
                    "queue_tool":true
                });
                let machine_filter = args
                    .get("machine_id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let engine_filter = args
                    .get("engine")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let compact = args.get("compact").and_then(Value::as_bool).unwrap_or(true);
                if machine_filter.is_some() || engine_filter.is_some() || compact {
                    apply_capabilities_filter(&mut result, machine_filter, engine_filter, compact);
                }
            }
            Ok(result)
        }
        other => unexpected_response(other),
    }
}

/// Filtre et/ou compacte la réponse `bridget_capabilities` pour réduire la charge MCP
/// (de ~300 Ko à quelques Ko selon `machine_id`, `engine`, `compact`).
pub(crate) fn apply_capabilities_filter(
    result: &mut Value,
    machine_id: Option<&str>,
    engine: Option<&str>,
    compact: bool,
) {
    let matches_machine = |entry: &Value| -> bool {
        match machine_id {
            None => true,
            Some(target) => entry
                .get("machine_id")
                .and_then(Value::as_str)
                .is_some_and(|m| m.eq_ignore_ascii_case(target)),
        }
    };
    let matches_engine = |entry: &Value| -> bool {
        match engine {
            None => true,
            Some(target) => {
                entry
                    .get("engine")
                    .and_then(Value::as_str)
                    .is_some_and(|e| e.eq_ignore_ascii_case(target))
                    || entry
                        .get("agent_type")
                        .and_then(Value::as_str)
                        .is_some_and(|a| {
                            a.to_ascii_lowercase()
                                .contains(&target.to_ascii_lowercase())
                        })
            }
        }
    };

    if let Some(fleet) = result.get_mut("fleet").and_then(Value::as_object_mut) {
        if let Some(options) = fleet.get_mut("options").and_then(Value::as_array_mut) {
            options.retain(|opt| matches_machine(opt) && matches_engine(opt));
            if compact {
                for opt in options.iter_mut() {
                    if let Some(obj) = opt.as_object() {
                        let mut slim = serde_json::Map::new();
                        for key in [
                            "machine_id",
                            "engine",
                            "model",
                            "tier",
                            "connection_id",
                            "default_effort",
                            "supported_efforts",
                        ] {
                            if let Some(val) = obj.get(key)
                                && !val.is_null()
                                && val.as_array().is_none_or(|a| !a.is_empty())
                            {
                                slim.insert(key.to_string(), val.clone());
                            }
                        }
                        *opt = Value::Object(slim);
                    }
                }
            }
        }
        if let Some(cats) = fleet
            .get_mut("connection_catalogues")
            .and_then(Value::as_array_mut)
        {
            cats.retain(|cat| matches_machine(cat) && matches_engine(cat));
            if compact {
                for cat in cats.iter_mut() {
                    if let Some(obj) = cat.as_object() {
                        let announced = obj
                            .get("model_checks")
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .filter(|m| {
                                        m.get("status").and_then(Value::as_str)
                                            != Some("not_announced")
                                    })
                                    .count()
                            })
                            .unwrap_or(0);
                        let mut slim = serde_json::Map::new();
                        for key in ["machine_id", "engine", "connection_id", "auth", "age_secs"] {
                            if let Some(val) = obj.get(key)
                                && !val.is_null()
                            {
                                slim.insert(key.to_string(), val.clone());
                            }
                        }
                        slim.insert("announced_models_count".into(), json!(announced));
                        *cat = Value::Object(slim);
                    }
                }
            }
        }
    }

    if let Some(providers) = result.get_mut("providers").and_then(Value::as_array_mut) {
        providers.retain(|p| matches_machine(p) && matches_engine(p));
        if compact {
            providers.retain(|p| p.get("can_run").and_then(Value::as_bool) != Some(false));
            for p in providers.iter_mut() {
                if let Some(obj) = p.as_object() {
                    let model_names: Vec<String> = obj
                        .get("models")
                        .and_then(Value::as_object)
                        .map(|m| m.keys().cloned().collect())
                        .unwrap_or_default();
                    let mut slim = serde_json::Map::new();
                    if let Some(v) = obj.get("agent_type") {
                        slim.insert("agent_type".into(), v.clone());
                    }
                    if let Some(v) = obj.get("machine_id") {
                        slim.insert("machine_id".into(), v.clone());
                    }
                    slim.insert(
                        "can_run".into(),
                        obj.get("can_run").cloned().unwrap_or(json!(true)),
                    );
                    slim.insert("models".into(), json!(model_names));
                    if let Some(q) = obj.get("queue") {
                        slim.insert("queue".into(), q.clone());
                    }
                    *p = Value::Object(slim);
                }
            }
        }
    }

    if compact && let Some(root) = result.as_object_mut() {
        root.remove("catalogue_guidance");
        root.insert(
            "filtered".into(),
            json!({
                "machine_id": machine_id,
                "engine": engine,
                "compact": true,
            }),
        );
    } else if (machine_id.is_some() || engine.is_some())
        && let Some(root) = result.as_object_mut()
    {
        root.insert(
            "filtered".into(),
            json!({
                "machine_id": machine_id,
                "engine": engine,
                "compact": false,
            }),
        );
    }
}

fn admission_refusal_context232(result: &mut Value, request_id: Option<&str>) {
    let Some(request_id) = request_id else {
        return;
    };
    if result["code"] != "permission_attestation_unavailable" {
        return;
    }
    if !result["detail"].is_object() {
        result["detail"] = json!({});
    }
    if let Some(message) = result["detail"].get("message").cloned() {
        result["detail"]["attestation_message"] = message;
    }
    result["detail"]["message"] = json!(
        "Une mission peut déjà être admise avec cette clé. Le contrôle d'attestation de cet appel a échoué ; le sort de l'admission reste inconnu."
    );
    result["detail"]["admission"] = json!({"request_id":request_id,"state":"outcome_unknown"});
    result["detail"]["admission_recovery"] = json!(
        "Le contrôle de cet appel a échoué ; cela ne prouve pas l'absence d'admission. La tâche peut déjà exister après une réponse perdue ou une relecture. Conserver cette même request_id et tous les paramètres ; vérifier son reçu après le retour du lien, sans appel manuel censé réparer les droits, sans nouvelle clé et sans mission de remplacement."
    );
}

fn recover_admission_reply171<T>(
    request_id: &str,
    is_pending: impl Fn(&T) -> bool,
    exchange: impl FnMut(Option<Instant>) -> Result<T, ClientError>,
) -> Result<T, ClientError> {
    recover_admission_with_budget171(
        request_id,
        is_pending,
        exchange,
        crate::communication::client::DAEMON_BUDGET,
    )
}

fn recover_admission_with_budget171<T>(
    request_id: &str,
    is_pending: impl Fn(&T) -> bool,
    mut exchange: impl FnMut(Option<Instant>) -> Result<T, ClientError>,
    recovery_budget: Duration,
) -> Result<T, ClientError> {
    let first = exchange(None);
    if !matches!(
        &first,
        Err(ClientError::Technical {
            code: "outcome_unknown",
            ..
        })
    ) && !first.as_ref().is_ok_and(&is_pending)
    {
        return first;
    }
    // Le même budget de récupération couvre toutes les relectures.
    // Même clé/enveloppe/preuve ; aucun nouveau choix ni lancement au rejeu.
    let deadline = Instant::now() + recovery_budget;
    loop {
        if Instant::now() >= deadline {
            return Err(ClientError::Technical {
                code: "outcome_unknown",
                message: format!(
                    "Rétablissez le lien natif, puis relisez la demande {request_id} avec la même clé et les mêmes arguments. Son issue finale reste inconnue : elle peut être en attente, admise ou refusée. Aucun nouveau lancement n'est justifié par cette réponse. Ne créez pas de doublon. Ce constat concerne cette lecture ; les autres travaux autorisés suivent leur propre état. Si le lien reste indisponible, demandez au responsable de lire le reçu de cette clé."
                ),
            });
        }
        match exchange(Some(deadline)) {
            Ok(value) if is_pending(&value) => {
                std::thread::sleep(
                    Duration::from_millis(250)
                        .min(deadline.saturating_duration_since(Instant::now())),
                );
            }
            Err(ClientError::Technical {
                code: "outcome_unknown" | "daemon_unreachable",
                ..
            }) => {
                // Une coupure de maintenance n'épuise pas à elle seule le budget.
                // Relire le même reçu ; une réponse terminale sera rendue telle quelle.
                std::thread::sleep(
                    Duration::from_millis(250)
                        .min(deadline.saturating_duration_since(Instant::now())),
                );
            }
            other => return other,
        }
    }
}

#[cfg(test)]
#[path = "delegation_mcp_admission_recovery171_tests.rs"]
mod admission_recovery171_tests;

#[cfg(test)]
#[path = "delegation_mcp_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "delegation_mcp_spec172_transport_tests.rs"]
mod spec172_transport_tests;

#[cfg(test)]
#[test]
fn duree363_budget_du_graphe_libre_ou_explicite_apres_24h() {
    let absent = parse_graph_budget(&json!({})).unwrap();
    assert_eq!(absent.max_duration_secs, None);
    let long = parse_graph_budget(&json!({"max_duration_secs": 90_000})).unwrap();
    assert_eq!(long.max_duration_secs, Some(90_000));
    for n in [29, MAX_GRAPH_BUDGET_DURATION_SECS + 1] {
        assert!(parse_graph_budget(&json!({"max_duration_secs": n})).is_err());
    }
}

#[cfg(test)]
#[test]
fn spec207_auto_duration_explains_default_and_replay() {
    let tool = tools(&json!({}))
        .into_iter()
        .find(|t| t["name"] == "bridget_auto_delegate")
        .unwrap();
    let duration = &tool["inputSchema"]["properties"]["reply_timeout"];
    assert!(duration.get("default").is_none());
    assert_eq!(
        duration["maximum"],
        bridget_transport::protocol::MAX_EXACT_DURATION_SECS
    );
    let help = duration["description"].as_str().unwrap();
    for term in [
        "14400",
        "parent",
        "rejeu",
        "keep_alive_secs",
        "wait_timeout",
    ] {
        assert!(help.contains(term));
    }
}

#[cfg(test)]
mod schema211_tests {
    use super::*;
    #[test]
    fn spec211_expected_base_schema_is_conditional_and_explicit() {
        let list = tools(&json!({}));
        let auto = list
            .iter()
            .find(|t| t["name"] == "bridget_auto_delegate")
            .unwrap();
        assert!(
            !auto["inputSchema"]["required"]
                .as_array()
                .unwrap()
                .contains(&json!("expected_base_commit"))
        );
        assert_eq!(
            auto["inputSchema"]["allOf"][0]["then"]["required"],
            json!(["expected_base_commit"])
        );
        assert!(
            auto["inputSchema"]["properties"]["expected_base_commit"]["description"]
                .as_str()
                .unwrap()
                .contains("Obligatoire")
        );
        assert!(auto["description"].as_str().unwrap().contains("hors Git"));
    }
}

#[cfg(test)]
mod continuation_receipt221_tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::net::UnixListener;

    fn continuation_response(disconnect: bool) {
        let socket = crate::mcp_identity::mock_socket("221-continuation-receipt");
        let listener = UnixListener::bind(&socket).unwrap();
        crate::mcp_identity::mock_private_identity(&socket, "owner", "instance");
        let backend = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(15)))
                .unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(&line).unwrap()["type"],
                "RegisterAuxiliary"
            );
            writeln!(
                stream,
                "{}",
                json!({"type":"Registered","agent_id":"owner","credential":null})
            )
            .unwrap();
            line.clear();
            reader.read_line(&mut line).unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(request["request"]["operation"], "continue");
            assert_eq!(request["request"]["task_id"], "same-task");
            assert_eq!(request["request"]["request_id"], "same-round-key");
            if disconnect {
                writeln!(stream, "{}", json!({"type":"Disconnect"})).unwrap();
            } else {
                // Une preuve autorisée peut dépasser les 10 s du budget lecture.
                std::thread::sleep(Duration::from_secs(11));
                writeln!(stream, "{}", json!({"type":"NativeDelegationResult","result":{
                    "task_id":"same-task","status":"mission_pending","round":2,"message_id":"same-message"}})).unwrap();
            }
            line.clear();
            assert_eq!(
                reader.read_line(&mut line).unwrap(),
                0,
                "aucun rejeu automatique"
            );
        });
        let identity = ResolvedIdentity {
            name: "owner".into(),
            instance_id: "instance".into(),
            delegated_origin: None,
        };
        let result = execute_with_proof(
            &identity,
            "bridget_task_continue",
            &json!({
            "task_id":"same-task","request_id":"same-round-key","task":"suite"}),
            &socket,
            None,
        );
        backend.join().unwrap();
        let _ = std::fs::remove_dir_all(socket.parent().unwrap());
        if disconnect {
            assert!(
                matches!(result, Err(ClientError::Technical {code:"outcome_unknown", message})
                if message.contains("task_id=same-task") && message.contains("request_id=same-round-key")
                    && message.contains("peut déjà être enregistrée") && message.contains("ne renvoyez pas")
                    && message.contains("autres travaux autorisés"))
            );
        } else {
            let result = result.expect("le reçu tardif doit être lu intégralement");
            assert_eq!(result["round"], 2);
            assert_eq!(result["message_id"], "same-message");
        }
    }
    #[test]
    fn spec221_continuation_receipt_outlives_read_budget_without_resend() {
        continuation_response(false);
    }
    #[test]
    fn spec221_continuation_lost_response_preserves_identifiers_without_resend() {
        continuation_response(true);
    }
}

const SPECIALISTS_ACTION_FIELDS: &[(&str, &[&str], &[&str])] = &[
    (
        "capture_history",
        &["request_id", "specialist_agent_id"],
        &["project_id", "after_seq", "limit"],
    ),
    ("profiles", &[], &["cursor", "limit"]),
    ("profile_versions", &["profile_id"], &["cursor", "limit"]),
    (
        "attach_profile",
        &[
            "request_id",
            "profile_id",
            "profile_revision",
            "expected_revision",
        ],
        &[],
    ),
    ("list", &[], &["cursor", "limit"]),
    ("search", &["role_id"], &["project_id", "cursor", "limit"]),
    ("get", &["specialist_agent_id"], &[]),
    (
        "declare_roles",
        &["request_id", "expected_revision", "roles"],
        &[],
    ),
    ("propose_profile", &["request_id", "definition"], &[]),
    (
        "propose_revision",
        &["request_id", "expected_revision", "definition"],
        &[],
    ),
    (
        "approve_revision",
        &["request_id", "profile_id", "revision"],
        &[],
    ),
    (
        "activate",
        &[
            "request_id",
            "specialist_agent_id",
            "profile_id",
            "profile_revision",
            "expected_revision",
            "scope",
            "durable",
            "auto_start",
        ],
        &["mandate", "budget", "launch_policy"],
    ),
    (
        "disable",
        &["request_id", "specialist_agent_id", "expected_revision"],
        &[],
    ),
    (
        "configure_mandate",
        &[
            "request_id",
            "specialist_agent_id",
            "expected_revision",
            "mandate",
            "scope",
            "auto_start",
        ],
        &["budget", "launch_policy"],
    ),
    (
        "revoke",
        &["request_id", "specialist_agent_id", "expected_revision"],
        &[],
    ),
    (
        "set_role_substitute",
        &[
            "request_id",
            "specialist_agent_id",
            "role_id",
            "project_id",
            "substitute_agent_id",
            "expected_revision",
            "expires_at",
        ],
        &["desktop_profile"],
    ),
    (
        "clear_role_substitute",
        &["request_id", "role_id", "project_id", "expected_revision"],
        &[],
    ),
    (
        "designate_role",
        &["request_id", "specialist_agent_id", "role_id", "official"],
        &[],
    ),
    (
        "memory_recall",
        &["specialist_agent_id", "project_id", "query"],
        &["cursor", "limit"],
    ),
    ("memory_versions", &["memory_id"], &["cursor", "limit"]),
    (
        "memory_write",
        &[
            "request_id",
            "specialist_agent_id",
            "project_id",
            "shared",
            "kind",
            "text",
            "source",
        ],
        &[],
    ),
    (
        "memory_correct",
        &[
            "request_id",
            "memory_id",
            "expected_revision",
            "text",
            "kind",
        ],
        &[],
    ),
    (
        "memory_forget",
        &["request_id", "memory_id", "expected_revision"],
        &[],
    ),
    ("export", &["profile_id", "revision"], &[]),
    ("import", &["request_id", "definition"], &[]),
    (
        "convert",
        &[
            "request_id",
            "specialist_agent_id",
            "profile_id",
            "profile_revision",
            "expected_revision",
        ],
        &[],
    ),
    (
        "request_role",
        &["request_id", "role_id", "project_id", "task"],
        &["specialist_agent_id", "distribution"],
    ),
    ("request_status", &["request_id"], &[]),
    (
        "request_team",
        &["request_id", "profile_id", "revision", "project_id", "task"],
        &[],
    ),
];

// Le filtre de transport et le schéma s'appuient sur les mêmes actions.
// La validation propre à chaque action reste assurée par le type fermé.
fn specialists_allowed_fields() -> &'static [&'static str] {
    static FIELDS: std::sync::LazyLock<Vec<&'static str>> = std::sync::LazyLock::new(|| {
        let mut fields = vec!["version", "action"];
        for action in SPECIALISTS_ACTION_FIELDS
            .iter()
            .map(|(name, _, _)| *name)
            .chain(["request_approval", "request_temporary"])
        {
            let (required, optional) =
                specialists_action_spec(action).expect("known specialist action");
            for name in required.iter().chain(optional.iter()) {
                if !fields.contains(name) {
                    fields.push(*name)
                }
            }
        }
        fields
    });
    FIELDS.as_slice()
}

fn specialists_action_spec(
    action: &str,
) -> Option<(&'static [&'static str], &'static [&'static str])> {
    if action == "request_approval" {
        return Some((&["request_id", "operation"], &[]));
    }
    if action == "request_temporary" {
        return Some((
            &["request_id", "profile_id", "profile_revision", "delegation"],
            &[],
        ));
    }
    SPECIALISTS_ACTION_FIELDS
        .iter()
        .find(|(name, _, _)| *name == action)
        .map(|(_, req, opt)| (*req, *opt))
}

fn specialists_format_accepted(required: &[&str], optional: &[&str]) -> String {
    let mut req = vec!["version", "action"];
    req.extend_from_slice(required);
    if optional.is_empty() {
        format!("obligatoires : {}", req.join(", "))
    } else {
        format!(
            "obligatoires : {} ; optionnels : {}",
            req.join(", "),
            optional.join(", ")
        )
    }
}

fn specialists_safe_field(key: &str) -> String {
    if !key.is_empty()
        && key.len() <= 64
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    {
        format!("`{key}`")
    } else {
        "(nom non affiché)".into()
    }
}

fn specialists_invalid_params_guidance(args: &Value) -> String {
    let correction: String = if args.get("version").and_then(Value::as_u64).is_none() {
        r#"Fournissez version:1 comme nombre JSON, sans guillemets. Le champ version est absent ou n'est pas un entier positif ; une chaîne comme "1" n'est pas acceptée."#.into()
    } else if args.get("action").and_then(Value::as_str) == Some("search")
        && args.get("role_id").and_then(Value::as_str).is_none()
    {
        r#"Fournissez role_id comme chaîne pour l’action search : ce champ est obligatoire. Pour consulter le catalogue sans filtre de rôle, utilisez {"version":1,"action":"list"}."#.into()
    } else if args.get("action").and_then(Value::as_str) == Some("catalogue") {
        "Utilisez une action du schéma, par exemple search. L’action catalogue n’existe pas.".into()
    } else if let Some(action) = args.get("action").and_then(Value::as_str) {
        if let Some((required, optional)) = specialists_action_spec(action) {
            let accepted_summary = specialists_format_accepted(required, optional);
            let obj = args.as_object();
            let unexpected = obj.and_then(|map| {
                map.keys().find(|k| {
                    let k = k.as_str();
                    k != "version"
                        && k != "action"
                        && !required.contains(&k)
                        && !optional.contains(&k)
                })
            });
            if let Some(key) = unexpected {
                let field = specialists_safe_field(key);
                let hint = if key == "query" && action == "list" {
                    r#" Le champ `query` sert uniquement à `memory_recall` ; utilisez {"version":1,"action":"list"} (avec `cursor`/`limit` optionnels) pour lister le catalogue, ou `action:"search"` avec `role_id` pour filtrer par rôle."#.to_string()
                } else if key == "query" {
                    " Le champ `query` sert uniquement à `memory_recall`.".to_string()
                } else {
                    let matching_actions: Vec<&str> = SPECIALISTS_ACTION_FIELDS
                        .iter()
                        .filter(|(_, r, o)| r.contains(&key.as_str()) || o.contains(&key.as_str()))
                        .map(|(name, _, _)| *name)
                        .take(4)
                        .collect();
                    if matching_actions.is_empty() {
                        String::new()
                    } else {
                        format!(
                            " Ce champ appartient aux actions : {}.",
                            matching_actions.join(", ")
                        )
                    }
                };
                format!(
                    "Le champ {field} n'est pas accepté pour l'action `{action}`.{hint} Champs acceptés pour `{action}` ({accepted_summary})."
                )
            } else {
                let missing: Vec<&str> = required
                    .iter()
                    .copied()
                    .filter(|k| obj.and_then(|m| m.get(*k)).is_none())
                    .collect();
                if !missing.is_empty() {
                    format!(
                        "Champ(s) obligatoire(s) manquant(s) pour l'action `{action}` : {}. Champs acceptés pour `{action}` ({accepted_summary}).",
                        missing.join(", ")
                    )
                } else {
                    format!(
                        "Type ou valeur invalide pour l'action `{action}`. Champs acceptés pour `{action}` ({accepted_summary})."
                    )
                }
            }
        } else {
            "Action inconnue pour bridget_specialists. Actions de lecture : `list` (cursor, limit), `search` (role_id obligatoire ; project_id, cursor, limit), `get` (specialist_agent_id), `profiles`, `memory_recall` (specialist_agent_id, project_id, query).".into()
        }
    } else {
        "Action absente ou non textuelle pour bridget_specialists. Actions de lecture : `list` (cursor, limit), `search` (role_id obligatoire), `get` (specialist_agent_id).".into()
    };
    format!(
        r#"{correction} Exemple de recherche : {{"version":1,"action":"search","role_id":"mainteneur-bridget"}}. Aucun appel envoyé : seul cet appel est refusé. Conservez les opérations déjà connues ; les autres travaux autorisés suivent leur propre état."#
    )
}

fn specialists_schema() -> Value {
    let text = json!({"type":"string","minLength":1,"maxLength":256});
    let scope = json!({"type":"object","properties":{"projects":{"type":"array","maxItems":64,"items":text},"transversal":{"type":"boolean"}},"additionalProperties":false});
    let budget = json!({"type":["object","null"],"properties":{"max_duration_secs":{"type":["integer","null"],"minimum":0},"max_facturable_tokens":{"type":["integer","null"],"minimum":0},"max_descendants":{"type":["integer","null"],"minimum":0}},"additionalProperties":false});
    let launch = json!({"type":["object","null"],"properties":{"agent_type":text,"cwd":{"type":"string","minLength":1,"maxLength":4096},"posture":{"enum":["discovery","development"]},"prepare_requirements":{"type":"boolean"}},"required":["agent_type","cwd","posture"],"additionalProperties":false});
    let definition = json!({"type":"object","properties":{
        "profile_id":text,"name":{"type":"string","minLength":1,"maxLength":80},"kind":{"enum":["profile","team"]},
        "instructions":{"type":"string","maxLength":8000},"roles":{"type":"array","maxItems":32,"items":text},
        "procedures":{"type":"array","maxItems":32,"items":{"type":"object","properties":{"name":text,"instructions":{"type":"string","maxLength":8000}},"required":["name","instructions"],"additionalProperties":false}},
        "requirements":{"type":"array","maxItems":32,"items":{"type":"object","properties":{"kind":{"enum":["tool","capability","program"]},"name":text},"required":["kind","name"],"additionalProperties":false}},
        "preferences":{"type":"object","properties":{"machine_id":text,"engine":text,"model":text,"effort":text},"additionalProperties":false},
        "members":{"type":"array","maxItems":32,"items":{"type":"object","properties":{"key":text,"role_id":text,"deliverable":{"type":"string","minLength":1,"maxLength":4000},"depends_on":{"type":"array","items":text,"maxItems":32}},"required":["key","role_id","deliverable"],"additionalProperties":false}},
        "provenance":{"type":["string","null"],"maxLength":4096}
    },"required":["profile_id","name","kind","instructions"],"additionalProperties":false});
    let mut fields = serde_json::Map::new();
    for name in [
        "request_id",
        "specialist_agent_id",
        "profile_id",
        "role_id",
        "project_id",
        "memory_id",
        "cursor",
    ] {
        fields.insert(name.into(), text.clone());
    }
    fields.insert(
        "limit".into(),
        json!({"type":"integer","minimum":1,"maximum":100}),
    );
    fields.insert(
        "expected_revision".into(),
        json!({"type":"integer","minimum":0}),
    );
    for name in ["revision", "profile_revision"] {
        fields.insert(name.into(), json!({"type":"integer","minimum":1}));
    }
    for name in ["durable", "auto_start", "official", "shared"] {
        fields.insert(name.into(), json!({"type":"boolean"}));
    }
    fields.insert(
        "task".into(),
        json!({"type":"string","minLength":1,"maxLength":32000}),
    );
    fields.insert(
        "text".into(),
        json!({"type":"string","minLength":1,"maxLength":16000}),
    );
    fields.insert("desktop_profile".into(),json!({
        "type":"object","additionalProperties":false,
        "description":"Facultatif pour une suppléance décidée par le responsable. Reçu du profil du Bureau déjà associé au mandat approuvé du suppléant présent dans ce projet. Aucun droit transféré.",
        "required":["profile_id","address","generation","revision"],
        "properties":{"profile_id":{"type":"string","format":"uuid"},"address":{"type":"string","format":"uuid"},
            "generation":{"type":"integer","minimum":0},"revision":{"type":"integer","minimum":1}}
    }));
    fields.insert("substitute_agent_id".into(),json!({"type":"string","format":"uuid","description":"Suppléant du titulaire nommé dans specialist_agent_id, limité au projet et à la fonction. Décision humaine requise. Lire la révision de suppléance avec search avant tout changement."}));
    fields.insert("expires_at".into(),json!({"type":"integer","minimum":1,"description":"Fin exclusive de la suppléance, en secondes depuis le 1er janvier 1970 UTC."}));
    fields.insert("distribution".into(), json!({"enum":["person","function","group","service"],
        "description":"Personne nommée (person, exige specialist_agent_id), titulaire unique (function), tous les membres désignés (group), ou un seul membre disponible (service). Les trois derniers modes excluent specialist_agent_id. Sans choix, sélection historique unique."}));
    fields.insert(
        "role_id".into(),
        json!({"type":"string","minLength":1,"maxLength":256,"description":"Identifiant de rôle (obligatoire pour search, designate_role et request_role ; non accepté par list)."}),
    );
    fields.insert(
        "query".into(),
        json!({"type":"string","maxLength":4096,"description":"Texte recherché en mémoire (action memory_recall uniquement ; non accepté par list ni search)."}),
    );
    fields.insert(
        "kind".into(),
        json!({"enum":["fact","decision","hypothesis","reported_result"]}),
    );
    fields.insert(
        "mandate".into(),
        json!({"type":["string","null"],"maxLength":16000}),
    );
    fields.insert("scope".into(), scope.clone());
    fields.insert("budget".into(), budget);
    fields.insert("launch_policy".into(), launch);
    fields.insert("definition".into(), definition);
    fields.insert("roles".into(),json!({"type":"array","maxItems":32,"items":{"type":"object","properties":{"role_id":text,"label":{"type":"string","minLength":1,"maxLength":160},"scope":scope},"required":["role_id","label","scope"],"additionalProperties":false}}));
    fields.insert("source".into(),json!({"oneOf":[
        {"type":"object","properties":{"kind":{"const":"statement"},"request_id":text},"required":["kind","request_id"],"additionalProperties":false},
        {"type":"object","properties":{"kind":{"const":"task"},"task_id":text,"round":{"type":"integer","minimum":1},"part":{"type":"integer","minimum":0},"digest":{"type":"string","pattern":"^[0-9a-f]{64}$"}},"required":["kind","task_id","round","digest"],"additionalProperties":false},
        {"type":"object","properties":{"kind":{"const":"message"},"message_id":text,"in_reply_to":text,"part":{"type":"integer","minimum":0},"digest":{"type":"string","pattern":"^[0-9a-f]{64}$"}},"required":["kind","message_id","in_reply_to","digest"],"additionalProperties":false},
        {"type":"object","properties":{"kind":{"const":"journal"},"agent_id":text,"file":{"type":"string","maxLength":4096},"from_seq":{"type":"integer","minimum":0},"to_seq":{"type":"integer","minimum":0},"part":{"type":"integer","minimum":0},"digest":{"type":"string","pattern":"^[0-9a-f]{64}$"}},"required":["kind","agent_id","file","from_seq","to_seq","digest"],"additionalProperties":false}
    ]}));
    fields.insert("after_seq".into(), json!({"type":"integer","minimum":0}));
    let mut branches = Vec::new();
    for (action, required, optional) in SPECIALISTS_ACTION_FIELDS {
        let mut properties = serde_json::Map::new();
        properties.insert("version".into(), json!({"const":1}));
        properties.insert("action".into(), json!({"const":action}));
        for name in required.iter().chain(optional.iter()) {
            properties.insert((*name).into(), fields[*name].clone());
        }
        let mut req = vec!["version", "action"];
        req.extend(required.iter().copied());
        if *action == "memory_versions" {
            properties.insert("cursor".into(), json!({"type":"integer","minimum":1}));
        }
        branches.push(json!({"type":"object","properties":properties,"required":req,"additionalProperties":false}));
    }
    let approved = branches
        .iter()
        .filter(|v| {
            matches!(
                v["properties"]["action"]["const"].as_str(),
                Some(
                    "approve_revision"
                        | "activate"
                        | "disable"
                        | "configure_mandate"
                        | "revoke"
                        | "designate_role"
                        | "set_role_substitute"
                        | "clear_role_substitute"
                        | "import"
                        | "convert"
                        | "request_role"
                )
            )
        })
        .cloned()
        .collect::<Vec<_>>();
    branches.push(json!({"type":"object","properties":{"version":{"const":1},"action":{"const":"request_approval"},
        "request_id":{"type":"string","format":"uuid"},"operation":{"oneOf":approved}},
        "required":["version","action","request_id","operation"],"additionalProperties":false}));
    json!({"type":"object","oneOf":branches})
}

#[cfg(test)]
mod tracking230_preflight_tests {
    use super::*;

    #[test]
    fn spec259_preflight_refs_name_bounded_ack_ids_and_preserve_refusals() {
        let error = || ClientError::Technical {
            code: "daemon_unreachable",
            message: "budget JSONL dépassé".into(),
        };
        let valid = json!({"task_ids":["task259", "other-task"]});
        let ClientError::Technical { message, .. } = pre_dispatch_failure(error(), "test", &valid)
        else {
            panic!()
        };
        assert!(message.contains("task_ids=[\"task259\",\"other-task\"]"));
        for invalid in [
            json!({"task_ids":["x".repeat(129)]}),
            json!({"task_ids":["task\nforged"]}),
            json!({"task_ids":["task259","task259"]}),
            json!({"task_ids":[3]}),
            json!({"task_ids":(0..17).map(|n| format!("task-{n}")).collect::<Vec<_>>()}),
        ] {
            let ClientError::Technical { message, .. } =
                pre_dispatch_failure(error(), "test", &invalid)
            else {
                panic!()
            };
            assert!(message.contains("les identifiants des tâches de cet appel"));
            assert!(!message.contains("task_ids="));
        }
        assert!(matches!(pre_dispatch_failure(ClientError::Technical {
            code:"native_delegation_refused",message:"refus conservé".into()}, "test", &valid),
            ClientError::Technical {code:"native_delegation_refused",message} if message=="refus conservé"));
    }

    #[test]
    fn spec259_wait_registration_failure_names_ids_without_wait_dispatch() {
        use std::io::{BufRead, BufReader, Write};
        use std::os::unix::net::UnixListener;
        let socket = crate::mcp_identity::mock_socket("259-wait-registration");
        let listener = UnixListener::bind(&socket).unwrap();
        crate::mcp_identity::mock_private_identity(&socket, "owner", "instance");
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut line = String::new();
            BufReader::new(stream.try_clone().unwrap())
                .read_line(&mut line)
                .unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(&line).unwrap()["type"],
                "DaemonIdentityRequest"
            );
            writeln!(stream, "{}", json!({"type":"DaemonIdentityReport","host":"fixture","db_path":"fixture","instance_id":"fixture","features":["wait_v1"]})).unwrap();
            drop(stream);
            for _ in 0..2 {
                let (stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut reader = BufReader::new(stream);
                line.clear();
                reader.read_line(&mut line).unwrap();
                assert_eq!(
                    serde_json::from_str::<Value>(&line).unwrap()["type"],
                    "RegisterAuxiliary"
                );
            }
        });
        let identity = ResolvedIdentity {
            name: "owner".into(),
            instance_id: "instance".into(),
            delegated_origin: None,
        };
        let result = execute(
            &identity,
            "bridget_task_wait",
            &json!({"task_ids":["task259"],"wait_timeout":1}),
            &socket,
        );
        assert!(
            matches!(&result, Err(ClientError::Technical {code:"daemon_unreachable",message})
            if message.contains("raccordement de cette session") && message.contains("task259")
                && message.contains("n'a pas été transmise")),
            "refus inattendu : {result:?}"
        );
        server.join().unwrap();
    }
    #[test]
    fn tracking230_refus_avant_depart_precise_etape_et_tache_sans_accuser_le_modele() {
        let error = pre_dispatch_failure(
            ClientError::Technical {
                code: "daemon_unreachable",
                message: "budget JSONL dépassé".into(),
            },
            "lecture des capacités d’attente",
            &json!({"task_id":"t230"}),
        );
        let ClientError::Technical { code, message } = error else {
            panic!()
        };
        assert_eq!(code, "daemon_unreachable");
        for text in [
            "task_id=t230",
            "n'a pas été transmise",
            "cause précise",
            "cet appel",
            "autres travaux autorisés",
        ] {
            assert!(message.contains(text));
        }
        assert!(matches!(
            pre_dispatch_failure(
                ClientError::InvalidParams("forme".into()),
                "test",
                &json!({})
            ),
            ClientError::InvalidParams(_)
        ));
    }

    #[test]
    fn auxiliary_identity_unproven_preflight_guides_transient_mismatch_and_unknown() {
        for cause in ["primary_absent", "primary_not_live"] {
            let ClientError::Technical { code, message } = pre_dispatch_failure(
                ClientError::Technical {
                    code: "auxiliary_identity_unproven",
                    message: format!("auxiliary_identity_unproven : {cause}"),
                },
                "raccordement préalable au plafond MCP",
                &json!({"task_id":"task-aux-1"}),
            ) else {
                panic!()
            };
            assert_eq!(code, "auxiliary_identity_unproven");
            for expected in [
                "Attendez quelques secondes la reconnexion",
                &format!("auxiliary_identity_unproven : {cause}"),
                "raccordement préalable au plafond MCP",
                "task_id=task-aux-1",
                "n'a pas été transmise",
                "cette connexion et cette session",
                "ne prouve pas un arrêt global",
                "autres travaux autorisés",
                "responsable Bridget",
            ] {
                assert!(
                    message.contains(expected),
                    "manquant ({expected}) : {message}"
                );
            }
        }

        for (cause, detail) in [
            ("credential_mismatch", "preuve locale ne correspond plus"),
            ("instance_mismatch", "autre incarnation ou instance"),
            ("connection_already_registered", "déjà enregistrée"),
        ] {
            let ClientError::Technical { code, message } = pre_dispatch_failure(
                ClientError::Technical {
                    code: "auxiliary_identity_unproven",
                    message: format!("auxiliary_identity_unproven : {cause}"),
                },
                "raccordement de cette session",
                &json!({"request_id":"req-aux-2"}),
            ) else {
                panic!()
            };
            assert_eq!(code, "auxiliary_identity_unproven");
            for expected in [
                "ne réessayez pas aveuglément",
                "attendez environ 20 secondes puis rejouez strictement le même appel",
                &format!("auxiliary_identity_unproven : {cause}"),
                detail,
                "request_id=req-aux-2",
                "pas un arrêt global",
                "autres travaux autorisés",
            ] {
                assert!(
                    message.contains(expected),
                    "manquant ({expected}) : {message}"
                );
            }
        }

        let ClientError::Technical { code, message } = pre_dispatch_failure(
            ClientError::Technical {
                code: "auxiliary_identity_unproven",
                message: "auxiliary_identity_unproven : future_cause".into(),
            },
            "raccordement",
            &json!({}),
        ) else {
            panic!()
        };
        assert_eq!(code, "auxiliary_identity_unproven");
        for expected in [
            "Cause précise inconnue",
            "vérification manquante",
            "auxiliary_identity_unproven : future_cause",
            "pas un arrêt global",
        ] {
            assert!(
                message.contains(expected),
                "manquant ({expected}) : {message}"
            );
        }
    }
}

#[cfg(test)]
mod workspace_text321_tests {
    use super::*;

    #[test]
    fn spec321_workspace_en_texte_json_suit_la_meme_validation() {
        let text = json!("{\"strategy\":\"shared\"}");
        assert!(matches!(
            parse_workspace(&text),
            Ok(WorkspaceRequest::Shared {})
        ));
        assert!(parse_workspace(&json!("{\"strategy\":\"shared\",\"x\":1}")).is_err());
        assert!(parse_workspace(&json!("pas du json")).is_err());
    }

    #[test]
    fn brief_prevalidation_refuses_unknown_fields_locally_without_consuming_request_id() {
        let identity = ResolvedIdentity {
            name: "owner".into(),
            instance_id: "instance".into(),
            delegated_origin: None,
        };
        for (field, payload) in [
            (
                "context",
                json!({"request_id":"req-brief-1","task":"t","cwd":"/tmp","brief":{"objective":"o","summary":"s","context":"extra"}}),
            ),
            (
                "scope",
                json!({"request_id":"req-brief-2","task":"t","cwd":"/tmp","brief":{"objective":"o","summary":"s","scope":"extra"}}),
            ),
            (
                "constraints",
                json!({"request_id":"req-brief-3","task":"t","cwd":"/tmp","brief":{"objective":"o","summary":"s","constraints":["c"]}}),
            ),
        ] {
            let Err(ClientError::InvalidParams(message)) = execute_with_proof(
                &identity,
                "bridget_auto_delegate",
                &payload,
                Path::new("/missing-never-touched.sock"),
                None,
            ) else {
                panic!("InvalidParams local attendu pour {field}");
            };
            assert!(
                message.contains(&format!("draft.{field} : champ inconnu")),
                "champ absent du message : {message}"
            );
            for expected in [
                "objective et summary",
                "results, decisions, questions, next_step, references et limitations",
                "n'a pas été envoyé",
                "request_id n'a pas été consommée",
            ] {
                assert!(
                    message.contains(expected),
                    "manquant ({expected}) : {message}"
                );
            }
        }

        // Un brief transmis en texte JSON valide est décodé comme workspace (mode compact).
        let text_brief = json!("{\"objective\":\"obj\",\"summary\":\"sum\"}");
        let parsed = parse_brief(&text_brief).unwrap();
        assert_eq!(parsed["objective"], "obj");
        assert_eq!(parsed["summary"], "sum");
        assert!(parse_brief(&json!("{\"context\":\"bad\"}")).is_err());

        // bridget_task_continue et bridget_delegate_graph pré-valident aussi brief localement.
        let Err(ClientError::InvalidParams(cont_msg)) = execute_with_proof(
            &identity,
            "bridget_task_continue",
            &json!({"task_id":"t-1","request_id":"r-1","task":"suite","brief":{"objective":"o","summary":"s","deliverable":"d"}}),
            Path::new("/missing-never-touched.sock"),
            None,
        ) else {
            panic!("InvalidParams attendu sur bridget_task_continue");
        };
        assert!(cont_msg.contains("draft.deliverable : champ inconnu"));

        let Err(ClientError::InvalidParams(graph_msg)) = execute_with_proof(
            &identity,
            "bridget_delegate_graph",
            &json!({"request_id":"g-1","steps":[{"step_id":"s1","delegation":{"task":"t","cwd":"/tmp","brief":{"objective":"o","summary":"s","scope":"bad"}}}]}),
            Path::new("/missing-never-touched.sock"),
            None,
        ) else {
            panic!("InvalidParams attendu sur bridget_delegate_graph");
        };
        assert!(graph_msg.contains("steps[0].delegation.brief"));
        assert!(graph_msg.contains("draft.scope : champ inconnu"));
    }

    #[test]
    fn spec313_delegate_graph_prevalidates_convergence_and_dag_locally() {
        let identity = ResolvedIdentity {
            name: "owner".into(),
            instance_id: "instance".into(),
            delegated_origin: None,
        };
        let never_touched = Path::new("/missing-never-touched.sock");

        // 1) Cycle DAG rejeté localement avant socket sans consommer request_id.
        let Err(ClientError::InvalidParams(cycle_msg)) = execute_with_proof(
            &identity,
            "bridget_delegate_graph",
            &json!({
                "request_id": "g-cycle-1",
                "steps": [
                    {"step_id":"a","depends_on":["b"],"delegation":{"task":"t1","cwd":"/tmp"}},
                    {"step_id":"b","depends_on":["a"],"delegation":{"task":"t2","cwd":"/tmp"}}
                ]
            }),
            never_touched,
            None,
        ) else {
            panic!("InvalidParams local attendu sur cycle DAG");
        };
        assert!(cycle_msg.contains("Cycle détecté"));
        assert!(cycle_msg.contains("steps[i].convergence"));
        assert!(cycle_msg.contains("request_id n'a pas été consommée"));

        // 2) max_iterations hors bornes (1 et 6) rejeté localement.
        for bad_max in [1, 6] {
            let Err(ClientError::InvalidParams(msg)) = execute_with_proof(
                &identity,
                "bridget_delegate_graph",
                &json!({
                    "request_id": format!("g-bad-max-{bad_max}"),
                    "steps": [{
                        "step_id": "impl",
                        "delegation": {"task":"code","cwd":"/tmp"},
                        "convergence": {
                            "max_iterations": bad_max,
                            "verify": {"task":"review","cwd":"/tmp","posture":"discovery"}
                        }
                    }]
                }),
                never_touched,
                None,
            ) else {
                panic!("InvalidParams attendu pour max_iterations={bad_max}");
            };
            assert!(msg.contains("max_iterations"));
            assert!(msg.contains("request_id n'a pas été consommée"));
        }

        // 3) Champ inconnu dans convergence ou verify.brief invalide rejetés localement.
        let Err(ClientError::InvalidParams(unknown_msg)) = execute_with_proof(
            &identity,
            "bridget_delegate_graph",
            &json!({
                "request_id": "g-unknown-conv",
                "steps": [{
                    "step_id": "impl",
                    "delegation": {"task":"code","cwd":"/tmp"},
                    "convergence": {
                        "verifier": {"task":"review","cwd":"/tmp"}
                    }
                }]
            }),
            never_touched,
            None,
        ) else {
            panic!("InvalidParams attendu sur champ inconnu dans convergence");
        };
        assert!(unknown_msg.contains("champ inconnu 'verifier'"));
        assert!(unknown_msg.contains("Exemple minimal"));

        let Err(ClientError::InvalidParams(brief_msg)) = execute_with_proof(
            &identity,
            "bridget_delegate_graph",
            &json!({
                "request_id": "g-bad-verify-brief",
                "steps": [{
                    "step_id": "impl",
                    "delegation": {"task":"code","cwd":"/tmp"},
                    "convergence": {
                        "verify": {
                            "task":"review",
                            "cwd":"/tmp",
                            "brief":{"objective":"o","summary":"s","context":"extra"}
                        }
                    }
                }]
            }),
            never_touched,
            None,
        ) else {
            panic!("InvalidParams attendu sur verify.brief");
        };
        assert!(brief_msg.contains("steps[0].convergence.verify.brief"));
        assert!(brief_msg.contains("draft.context : champ inconnu"));

        // 4) Parsing nominal : objet JSON et texte JSON encodé (mode compact), avec défauts.
        let parsed = parse_delegate_graph(&json!({
            "request_id": "g-ok-1",
            "steps": [{
                "step_id": "impl",
                "delegation": {"task":"code","cwd":"/tmp"},
                "convergence": "{\"verify\":{\"task\":\"review\",\"cwd\":\"/tmp\",\"posture\":\"discovery\"}}"
            }]
        }))
        .expect("convergence valide attendue");
        let conv = parsed.steps[0].convergence.as_ref().unwrap();
        assert_eq!(conv.max_iterations, DEFAULT_CONVERGENCE_ITERATIONS);
        assert!(conv.stop_on_stagnation);
        assert_eq!(conv.verify.task, "review");
        assert_eq!(conv.verify.posture, Some(SpawnPosture::Discovery));

        // 5) Schéma complet expose convergence, verify, max_iterations (2..=5) et stop_on_stagnation.
        let graph_tool = tools(&json!({}))
            .into_iter()
            .find(|t| t["name"] == "bridget_delegate_graph")
            .unwrap();
        let conv_schema =
            &graph_tool["inputSchema"]["properties"]["steps"]["items"]["properties"]["convergence"];
        assert_eq!(conv_schema["type"], "object");
        assert_eq!(conv_schema["required"], json!(["verify"]));
        assert_eq!(conv_schema["properties"]["max_iterations"]["minimum"], 2);
        assert_eq!(conv_schema["properties"]["max_iterations"]["maximum"], 5);
        assert_eq!(conv_schema["properties"]["max_iterations"]["default"], 3);
        assert_eq!(
            conv_schema["properties"]["stop_on_stagnation"]["default"],
            true
        );
    }

    #[test]
    fn spec314_delegate_graph_prevalidates_gate_escalation_and_fallback_locally() {
        let identity = ResolvedIdentity {
            name: "owner".into(),
            instance_id: "instance".into(),
            delegated_origin: None,
        };
        let never_touched = Path::new("/missing-never-touched.sock");

        // 1) Gate avec shell explicite interdit localement sans toucher le socket.
        let Err(ClientError::InvalidParams(msg)) = execute_with_proof(
            &identity,
            "bridget_delegate_graph",
            &json!({
                "request_id": "g314-shell",
                "steps": [{
                    "step_id": "impl",
                    "delegation": {"task":"code","cwd":"/tmp"},
                    "convergence": {
                        "gate": {"argv": ["sh", "-c", "cargo test"]},
                        "verify": {"task":"review","cwd":"/tmp","posture":"discovery"}
                    }
                }]
            }),
            never_touched,
            None,
        ) else {
            panic!("InvalidParams attendu sur gate shell");
        };
        assert!(msg.contains("convergence.gate invalide"));
        assert!(msg.contains("request_id n'a pas été consommée"));

        // 2) Gate interdit en posture discovery.
        let Err(ClientError::InvalidParams(msg)) = execute_with_proof(
            &identity,
            "bridget_delegate_graph",
            &json!({
                "request_id": "g314-gate-disc",
                "steps": [{
                    "step_id": "impl",
                    "delegation": {"task":"code","cwd":"/tmp","posture":"discovery"},
                    "convergence": {
                        "gate": {"argv": ["cargo", "test"]},
                        "verify": {"task":"review","cwd":"/tmp","posture":"discovery"}
                    }
                }]
            }),
            never_touched,
            None,
        ) else {
            panic!("InvalidParams attendu sur gate en discovery");
        };
        assert!(msg.contains("discovery"));

        // 3) cancel_graph incompatible avec branche de repli.
        let Err(ClientError::InvalidParams(msg)) = execute_with_proof(
            &identity,
            "bridget_delegate_graph",
            &json!({
                "request_id": "g314-cancel-fb",
                "on_failure": "cancel_graph",
                "steps": [
                    {"step_id":"a","delegation":{"task":"t1","cwd":"/tmp"}},
                    {"step_id":"b","depends_on":["a"],"when":"any_failed","delegation":{"task":"t2","cwd":"/tmp"}}
                ]
            }),
            never_touched,
            None,
        ) else {
            panic!("InvalidParams attendu sur cancel_graph + fallback");
        };
        assert!(msg.contains("cancel_graph"));

        // 4) escalation on_stagnation=true avec stop_on_stagnation=false refusé.
        let Err(ClientError::InvalidParams(msg)) = execute_with_proof(
            &identity,
            "bridget_delegate_graph",
            &json!({
                "request_id": "g314-esc-stag",
                "steps": [{
                    "step_id": "impl",
                    "delegation": {"task":"code","cwd":"/tmp"},
                    "convergence": {
                        "stop_on_stagnation": false,
                        "escalation": {"model": "claude-opus-4-6", "on_stagnation": true},
                        "verify": {"task":"review","cwd":"/tmp","posture":"discovery"}
                    }
                }]
            }),
            never_touched,
            None,
        ) else {
            panic!("InvalidParams attendu sur on_stagnation + !stop_on_stagnation");
        };
        assert!(msg.contains("stop_on_stagnation=false"));

        // 4b) escalation avec seulement extra_iterations + candidates=1 refusé avec guidage actionnable,
        // et accepté avec candidates=2.
        let Err(ClientError::InvalidParams(msg)) = execute_with_proof(
            &identity,
            "bridget_delegate_graph",
            &json!({
                "request_id": "g314-esc-no-override",
                "steps": [{
                    "step_id": "impl",
                    "delegation": {"task":"code","cwd":"/tmp","posture":"development","expected_base_commit":"0123456789abcdef0123456789abcdef01234567","workspace":{"strategy":"worktree"}},
                    "convergence": {
                        "escalation": {"extra_iterations": 1, "candidates": 1},
                        "verify": {"task":"review","cwd":"/tmp","posture":"discovery","workspace":{"strategy":"commit_view"}}
                    }
                }]
            }),
            never_touched,
            None,
        ) else {
            panic!("InvalidParams attendu sur escalation sans surcharge (candidates=1 seul)");
        };
        assert!(msg.contains("candidates >= 2"), "{msg}");
        assert!(msg.contains("candidates=1 seul ne suffit pas"), "{msg}");

        let parsed_bon = parse_delegate_graph(&json!({
            "request_id": "g314-esc-candidates-2",
            "steps": [{
                "step_id": "impl",
                "delegation": {"task":"code","cwd":"/tmp","posture":"development","expected_base_commit":"0123456789abcdef0123456789abcdef01234567","workspace":{"strategy":"worktree"}},
                "convergence": {
                    "escalation": {"extra_iterations": 1, "candidates": 2},
                    "verify": {"task":"review","cwd":"/tmp","posture":"discovery","workspace":{"strategy":"commit_view"}}
                }
            }]
        }))
        .expect("escalation avec candidates=2 doit être acceptée");
        let esc_bon = parsed_bon.steps[0]
            .convergence
            .as_ref()
            .unwrap()
            .escalation
            .as_ref()
            .unwrap();
        assert_eq!(esc_bon.candidates, 2);
        assert_eq!(esc_bon.extra_iterations, 1);

        // 5) Parsing nominal complet : gate + escalation + different_provider + branche on_outcome.
        let parsed = parse_delegate_graph(&json!({
            "request_id": "g314-ok",
            "steps": [
                {
                    "step_id": "impl",
                    "delegation": {"task":"code","cwd":"/tmp","posture":"development"},
                    "convergence": {
                        "max_iterations": 3,
                        "different_provider": true,
                        "gate": {"argv": ["cargo", "test", "--lib"], "timeout_secs": 90},
                        "escalation": {"engine": "claude", "model": "claude-opus-4-6", "extra_iterations": 2},
                        "verify": {"task":"review","cwd":"/tmp","posture":"discovery"}
                    }
                },
                {
                    "step_id": "plan_b",
                    "depends_on": ["impl"],
                    "when": "on_outcome",
                    "when_outcomes": ["stagnated", "max_iterations_reached"],
                    "delegation": {"task":"fallback","cwd":"/tmp"}
                }
            ]
        }))
        .expect("graphe Spec 314 valide attendu");
        let conv = parsed.steps[0].convergence.as_ref().unwrap();
        assert!(conv.different_provider);
        assert_eq!(conv.gate.as_ref().unwrap().timeout_secs, 90);
        assert_eq!(conv.escalation.as_ref().unwrap().extra_iterations, 2);
        assert_eq!(parsed.steps[1].when, GraphStepCondition::OnOutcome);
        assert_eq!(
            parsed.steps[1].when_outcomes,
            vec![
                "stagnated".to_string(),
                "max_iterations_reached".to_string()
            ]
        );
    }

    #[test]
    fn capabilities_filter_and_compact_slashes_payload_size() {
        let mut raw = json!({
            "version": 1,
            "catalogue_guidance": { "long": "x".repeat(1500) },
            "fleet": {
                "options": [
                    { "machine_id": "cartae", "engine": "codex", "model": "gpt-6.2-sol", "connection_id": "codex-cartae", "default_effort": "high", "supported_efforts": ["high"], "entitlement": "unknown", "provenance": "declared", "observed_at": null },
                    { "machine_id": "cartae", "engine": "claude", "model": "claude-sonnet-5-5", "connection_id": "claude-cartae", "default_effort": null, "supported_efforts": [] },
                    { "machine_id": "ksstore", "engine": "codex", "model": "gpt-6-sol", "connection_id": "codex-ks" }
                ],
                "connection_catalogues": [
                    {
                        "machine_id": "cartae",
                        "engine": "codex",
                        "connection_id": "codex-cartae",
                        "auth": "reported_present",
                        "age_secs": 12,
                        "model_check_guidance": { "a": "y".repeat(2000) },
                        "model_checks": [
                            { "model": "gpt-6.2-sol", "status": "announced_access_unverified" },
                            { "model": "old-model", "status": "not_announced" }
                        ]
                    },
                    {
                        "machine_id": "ksstore",
                        "engine": "codex",
                        "connection_id": "codex-ks",
                        "auth": "reported_present",
                        "age_secs": 40,
                        "model_check_guidance": { "a": "z".repeat(2000) },
                        "model_checks": []
                    }
                ]
            },
            "providers": [
                { "agent_type": "codex-pro", "machine_id": "cartae", "can_run": true, "models": { "gpt-6.2-sol": { "efforts": ["high"] } }, "constraints": [] },
                { "agent_type": "broken-glm", "machine_id": "cartae", "can_run": false, "models": {} }
            ]
        });
        let before = serde_json::to_string(&raw).unwrap().len();
        apply_capabilities_filter(&mut raw, Some("cartae"), Some("codex"), true);
        let after = serde_json::to_string(&raw).unwrap().len();
        assert!(after * 5 < before, "before={before} after={after}");
        assert_eq!(raw["fleet"]["options"].as_array().unwrap().len(), 1);
        assert_eq!(raw["fleet"]["options"][0]["model"], "gpt-6.2-sol");
        assert_eq!(
            raw["fleet"]["connection_catalogues"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            raw["fleet"]["connection_catalogues"][0]["announced_models_count"],
            1
        );
        assert!(raw.get("catalogue_guidance").is_none());
        assert_eq!(raw["providers"].as_array().unwrap().len(), 1);
        assert_eq!(raw["filtered"]["compact"], true);
    }

    #[test]
    fn delegate_graph_parses_and_validates_specialist_handoff() {
        let parsed = parse_delegate_graph(&json!({
            "request_id": "g-handoff-1",
            "on_complete_handoff": {
                "role_id": "responsable-mise-en-production-opus2d",
                "message": "Publier le lot validé sur Cartae",
                "include_blackboard": true,
                "include_commits": true
            },
            "steps": [
                { "step_id": "build", "delegation": { "task": "build", "cwd": "/tmp" } }
            ]
        }))
        .expect("on_complete_handoff valide");
        let handoff = parsed.on_complete_handoff.expect("handoff présent");
        assert_eq!(handoff.role_id, "responsable-mise-en-production-opus2d");
        assert_eq!(handoff.on_states, vec!["completed".to_string()]);
        assert!(handoff.include_blackboard);
        assert!(handoff.include_commits);

        assert!(
            parse_delegate_graph(&json!({
                "request_id": "g-handoff-bad",
                "on_complete_handoff": {
                    "role_id": "role-x",
                    "on_states": ["unknown_state"]
                },
                "steps": [
                    { "step_id": "build", "delegation": { "task": "build", "cwd": "/tmp" } }
                ]
            }))
            .is_err()
        );
    }

    #[test]
    fn graph_workspace_base_from_step_hoists_cleanly_to_step_and_rejects_conflict() {
        let sha = "a".repeat(40);
        let parsed = parse_delegate_graph(&json!({
            "request_id": "g-chain-hoist",
            "steps": [
                {
                    "step_id": "vague3a",
                    "delegation": {
                        "task": "lot A",
                        "cwd": "/tmp",
                        "expected_base_commit": sha,
                        "workspace": { "strategy": "worktree" }
                    }
                },
                {
                    "step_id": "vague3b",
                    "depends_on": ["vague3a"],
                    "delegation": {
                        "task": "lot B",
                        "cwd": "/tmp",
                        "workspace": { "strategy": "worktree", "base_from_step": "vague3a" }
                    }
                }
            ]
        }))
        .expect("workspace.base_from_step accepté");
        assert_eq!(parsed.steps[1].base_from_step.as_deref(), Some("vague3a"));
        assert!(matches!(
            parsed.steps[1].delegation.workspace,
            Some(WorkspaceRequest::Worktree { .. })
        ));

        // Conflit entre step.base_from_step et delegation.workspace.base_from_step -> refusé.
        assert!(
            parse_delegate_graph(&json!({
                "request_id": "g-chain-conflict",
                "steps": [
                    { "step_id": "a", "delegation": { "task": "a", "cwd": "/tmp" } },
                    {
                        "step_id": "b",
                        "depends_on": ["a"],
                        "base_from_step": "a",
                        "delegation": {
                            "task": "b",
                            "cwd": "/tmp",
                            "workspace": { "strategy": "worktree", "base_from_step": "autre" }
                        }
                    }
                ]
            }))
            .is_err()
        );
    }

    #[test]
    fn spec323_roadmap_ref_parsed_and_rejected_locally() {
        let auto = parse_auto_delegate_object(
            &json!({
                "task": "implementer lot 1a",
                "cwd": "/tmp",
                "roadmap_ref": {
                    "project_id": "bridget",
                    "item_id": "BR-C6-PONT-KAIRN",
                    "url": "https://roadmap.cartae.app/?project=bridget#BR-C6-PONT-KAIRN"
                }
            }),
            "delegation",
            "req-spec323-auto".into(),
        )
        .expect("roadmap_ref valide accepte");
        let rref = auto.roadmap_ref.expect("roadmap_ref present");
        assert_eq!(rref.project_id, "bridget");
        assert_eq!(rref.item_id, "BR-C6-PONT-KAIRN");
        assert_eq!(
            rref.url.as_deref(),
            Some("https://roadmap.cartae.app/?project=bridget#BR-C6-PONT-KAIRN")
        );

        let graph = parse_delegate_graph(&json!({
            "request_id": "g-spec323",
            "roadmap_ref": {
                "project_id": "bridget",
                "item_id": "BR-C6-PONT-KAIRN"
            },
            "steps": [
                {
                    "step_id": "lot1a",
                    "roadmap_ref": "{\"project_id\":\"bridget\",\"item_id\":\"spec323-lot1a-roadmap-ref-liens\"}",
                    "delegation": { "task": "lot 1a", "cwd": "/tmp" }
                }
            ]
        }))
        .expect("roadmap_ref graphe et etape acceptes");
        assert_eq!(
            graph.roadmap_ref.as_ref().map(|r| r.item_id.as_str()),
            Some("BR-C6-PONT-KAIRN")
        );
        assert_eq!(
            graph.steps[0]
                .roadmap_ref
                .as_ref()
                .map(|r| r.item_id.as_str()),
            Some("spec323-lot1a-roadmap-ref-liens")
        );

        let identity = ResolvedIdentity {
            name: "owner".into(),
            instance_id: "instance".into(),
            delegated_origin: None,
        };
        let never_touched = Path::new("/missing-never-touched.sock");

        // Rejet local sur URL javascript: sans consommer la requete.
        let Err(ClientError::InvalidParams(msg_xss)) = execute_with_proof(
            &identity,
            "bridget_auto_delegate",
            &json!({
                "request_id": "req-spec323-xss",
                "task": "t",
                "cwd": "/tmp",
                "roadmap_ref": {
                    "project_id": "bridget",
                    "item_id": "BR-1",
                    "url": "javascript:alert(1)"
                }
            }),
            never_touched,
            None,
        ) else {
            panic!("InvalidParams attendu sur URL javascript:");
        };
        assert!(
            msg_xss.contains("https://"),
            "message inattendu : {msg_xss}"
        );

        // Rejet local sur item_id invalide dans bridget_delegate_graph.
        let Err(ClientError::InvalidParams(msg_bad_id)) = execute_with_proof(
            &identity,
            "bridget_delegate_graph",
            &json!({
                "request_id": "g-spec323-bad-id",
                "roadmap_ref": {
                    "project_id": "bridget",
                    "item_id": "id avec espace"
                },
                "steps": [
                    { "step_id": "s1", "delegation": { "task": "t", "cwd": "/tmp" } }
                ]
            }),
            never_touched,
            None,
        ) else {
            panic!("InvalidParams attendu sur item_id avec espace");
        };
        assert!(
            msg_bad_id.contains("roadmap_ref.item_id"),
            "message inattendu : {msg_bad_id}"
        );
    }

    #[test]
    fn inc_20261206_delegate_graph_worktree_without_base_commit_names_missing_fields() {
        let identity = ResolvedIdentity {
            name: "owner".into(),
            instance_id: "instance".into(),
            delegated_origin: None,
        };
        let never_touched = Path::new("/missing-never-touched.sock");

        // Cas reel de l'incident inc-20261206-eb4d1f57 : etape 2 avec depends_on et
        // workspace=worktree sans base_from_step ni expected_base_commit.
        let Err(ClientError::InvalidParams(msg)) = execute_with_proof(
            &identity,
            "bridget_delegate_graph",
            &json!({
                "request_id": "g-inc-eb4d1f57",
                "steps": [
                    {
                        "step_id": "etape-1",
                        "delegation": {
                            "task": "produire le commit",
                            "cwd": "/tmp",
                            "workspace": { "strategy": "shared" }
                        }
                    },
                    {
                        "step_id": "etape-2",
                        "depends_on": ["etape-1"],
                        "delegation": {
                            "task": "valider en worktree",
                            "cwd": "/tmp",
                            "workspace": { "strategy": "worktree" }
                        }
                    }
                ]
            }),
            never_touched,
            None,
        ) else {
            panic!(
                "InvalidParams local attendu pour worktree sans expected_base_commit ni base_from_step"
            );
        };
        assert_ne!(msg.trim(), "graph_invalid");
        for expected in [
            "steps[1]",
            "etape-2",
            "expected_base_commit",
            "base_from_step",
            "etape-1",
            "request_id",
        ] {
            assert!(
                msg.contains(expected),
                "element manquant ({expected}) dans le refus : {msg}"
            );
        }

        // Avec base_from_step renseigne, la pre-validation locale accepte le graphe.
        let parsed = parse_delegate_graph(&json!({
            "request_id": "g-inc-eb4d1f57-ok",
            "steps": [
                {
                    "step_id": "etape-1",
                    "delegation": {
                        "task": "produire le commit",
                        "cwd": "/tmp",
                        "workspace": { "strategy": "shared" }
                    }
                },
                {
                    "step_id": "etape-2",
                    "depends_on": ["etape-1"],
                    "base_from_step": "etape-1",
                    "delegation": {
                        "task": "valider en worktree",
                        "cwd": "/tmp",
                        "workspace": { "strategy": "worktree" }
                    }
                }
            ]
        }))
        .expect("base_from_step doit satisfaire la pre-validation worktree");
        assert_eq!(parsed.steps[1].base_from_step.as_deref(), Some("etape-1"));
    }

    #[test]
    fn spec472_wait_resume_helpers_preserve_remaining_budget_and_filter_disruptions() {
        let msg = WrapperToDaemon::NativeDelegation {
            request: NativeDelegationRequest::Wait {
                task_ids: vec!["t-1".into()],
                wait_timeout: Some(120),
            },
        };
        assert_eq!(extract_wait_timeout_from_message(&msg), Some(120));
        let resumed = with_remaining_wait_timeout(&msg, 47);
        assert_eq!(extract_wait_timeout_from_message(&resumed), Some(47));

        let status_msg = WrapperToDaemon::NativeDelegation {
            request: NativeDelegationRequest::Status {
                task_id: "t-1".into(),
            },
        };
        assert_eq!(extract_wait_timeout_from_message(&status_msg), None);

        assert!(is_resumable_wait_disruption(&Err(ClientError::Technical {
            code: "daemon_unreachable",
            message: "socket fermee".into(),
        })));
        assert!(is_resumable_wait_disruption(&Err(ClientError::Technical {
            code: "outcome_unknown",
            message: "EOF".into(),
        })));
        assert!(is_resumable_wait_disruption(&Ok(
            DaemonToWrapper::NativeDelegationResult {
                result: json!({
                    "status": "refused",
                    "code": "permission_attestation_unavailable",
                    "detail": {"cause": "origin_binding_unavailable"}
                })
            }
        )));
        assert!(!is_resumable_wait_disruption(&Ok(
            DaemonToWrapper::NativeDelegationResult {
                result: json!({"status": "working"})
            }
        )));
    }
}

#[cfg(test)]
mod verify_commit_view_tests {
    use super::*;

    fn graph(verify: Value) -> Value {
        json!({"request_id":"g-verify-cv","steps":[{
            "step_id":"impl",
            "delegation":{"task":"code","cwd":"/tmp","expected_base_commit":"a".repeat(40),
                "posture":"development","workspace":{"strategy":"worktree"}},
            "convergence":{"verify":verify}}]})
    }

    #[test]
    fn verificateur_commit_view_sans_sha_herite_de_la_tete_produite() {
        if !crate::workspace_git::COMMIT_VIEW_LAUNCH_ENABLED {
            return;
        }
        let parsed = parse_delegate_graph(&graph(json!({"task":"revue","cwd":"/tmp",
            "posture":"discovery","workspace":{"strategy":"commit_view"}})));
        assert!(parsed.is_ok(), "{parsed:?}");
        // La lecture seule reste exigée pour une vue de commit.
        let Err(ClientError::InvalidParams(message)) = parse_delegate_graph(&graph(json!({
            "task":"revue","cwd":"/tmp","workspace":{"strategy":"commit_view"}})))
        else {
            panic!("posture=discovery attendue");
        };
        assert!(message.contains("posture=discovery"));
    }
}

#[cfg(test)]
mod class_s_confirmation_tests {
    use super::*;

    fn pin(model: Option<&str>, reason: &str) -> bridget_transport::protocol::DelegationPin {
        bridget_transport::protocol::DelegationPin {
            model: model.map(str::to_string),
            engine: None,
            machine_id: None,
            reason: reason.into(),
            strict: false,
        }
    }

    #[test]
    fn gemini_neon_no_longer_needs_confirmation_and_keeps_old_pinned_envelope() {
        let model = Some("gemini-4-neon-xhigh");
        let mut task = "travail".to_string();
        enforce_class_s_model_confirmation(model, None, false, "p", &mut task).unwrap();
        assert_eq!(task, "travail");

        let confirmed = pin(model, "Analyse de la dette technique du projet");
        enforce_class_s_model_confirmation(model, Some(&confirmed), false, "p", &mut task).unwrap();
        assert_eq!(
            task,
            "[Justification modèle classe S : Analyse de la dette technique du projet]\n\ntravail"
        );
    }

    #[test]
    fn modele_classe_s_impose_demande_confirmation_puis_l_accorde() {
        let mut task = "travail".to_string();
        let Err(ClientError::InvalidParams(message)) = enforce_class_s_model_confirmation(
            Some("claude-opus-5-5"),
            None,
            false,
            "bridget_auto_delegate",
            &mut task,
        ) else {
            panic!("confirmation attendue");
        };
        assert!(
            message.contains("classe S")
                && message.contains("tier=\"A\"")
                && message.contains("pin")
        );
        assert!(!message.contains(['\u{2014}', '\u{2013}']));
        assert!(
            !message.contains("monument"),
            "aucune raison toute faite à recopier"
        );
        // Une raison de pin portant sur une machine ne confirme pas le modèle.
        let machine_only = pin(None, "Chrome Metal disponible sur le M1 seulement");
        assert!(
            enforce_class_s_model_confirmation(
                Some("claude-opus-5-5"),
                Some(&machine_only),
                false,
                "p",
                &mut task
            )
            .is_err()
        );
        // Confirmée : accordée et tracée dans la consigne.
        let confirmed = pin(
            Some("claude-opus-5-5"),
            "Refonte du solveur de contraintes, échec en A",
        );
        enforce_class_s_model_confirmation(
            Some("claude-opus-5-5"),
            Some(&confirmed),
            false,
            "p",
            &mut task,
        )
        .unwrap();
        assert!(task.starts_with("[Justification modèle classe S : Refonte du solveur"));
        // Classe S déjà justifiée par tier=S, ou modèle de classe A : rien à demander.
        assert!(
            enforce_class_s_model_confirmation(Some("gpt-6.2-astra"), None, true, "p", &mut task)
                .is_ok()
        );
        assert!(
            enforce_class_s_model_confirmation(
                Some("claude-sonnet-5-5"),
                None,
                false,
                "p",
                &mut task
            )
            .is_ok()
        );
        assert!(enforce_class_s_model_confirmation(None, None, false, "p", &mut task).is_ok());
    }
}

#[cfg(test)]
mod co_location_tests {
    use super::*;

    fn graph(child_pin: Value, parent_extra: Value) -> Value {
        let mut parent = json!({"step_id":"correction","delegation":{"task":"corriger","cwd":"/tmp",
            "expected_base_commit":"a".repeat(40),"posture":"development","workspace":{"strategy":"worktree"}}});
        if let Some(pin) = parent_extra.get("pin") {
            parent["pin"] = pin.clone();
            parent["delegation"]["task"] =
                json!("[Justification machine (cartae) : essai]\n\ncorriger");
        }
        json!({"request_id":"g-coloc","steps":[parent,
            {"step_id":"controles_m1","depends_on":["correction"],"base_from_step":"correction","pin":child_pin,
             "delegation":{"task":"[Justification machine (macbook-m1) : Chrome]\n\nmesurer","cwd":"/tmp",
               "posture":"development","workspace":{"strategy":"worktree"}}}]})
    }

    #[test]
    fn etape_de_base_placee_sur_la_machine_exigee_ou_refus_des_l_admission() {
        let pin =
            json!({"machine_id":"macbook-m1","reason":"Chrome Metal sur le M1","strict":true});
        let parsed = parse_delegate_graph(&graph(pin.clone(), json!({}))).expect("graphe admis");
        let parent_pin = parsed.steps[0].pin.as_ref().expect("pin de colocalisation");
        assert_eq!(parent_pin.machine_id.as_deref(), Some("macbook-m1"));
        assert!(parent_pin.strict);
        let conflict = graph(
            pin,
            json!({"pin":{"machine_id":"cartae","reason":"données sur cartae","strict":true}}),
        );
        let Err(ClientError::InvalidParams(message)) = parse_delegate_graph(&conflict) else {
            panic!("refus attendu");
        };
        assert!(message.contains("même machine"), "{message}");
    }
}
