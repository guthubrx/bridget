//! Les droits de la liaison de projet ne sont jamais portés par l'adresse créée.
use super::*;
use crate::agent_profile::personal::project_scope;
use crate::agent_profile::{
    AgentProfileError, AgentProfileStore,
    personal::{PersonalAddress, PersonalInbox, ProfileBinding},
};
use bridget_transport::protocol::{DesktopAddressOperation, DesktopAddressRequest};

#[derive(PartialEq, Eq)]
struct Authority {
    operator: String,
    instance: String,
    primary: String,
    scope: String,
}

fn authority(st: &DaemonState, conn: &str) -> Option<Authority> {
    verified_operator(st, conn, ClientCapability::DesktopAddressV1)
}

fn verified_operator(
    st: &DaemonState,
    conn: &str,
    capability: ClientCapability,
) -> Option<Authority> {
    let hello = st.client_negotiations.get(conn)?;
    let (operator, instance) = live_connection_identity(st, conn)?;
    if !st.auxiliary_connections.contains(conn)
        || !hello.capabilities.contains(&capability)
        || hello.issuer_scope != crate::communication::issuer_scope(&instance)
    {
        return None;
    }
    bound_operator(st, conn, operator, instance)
}

fn bound_operator(
    st: &DaemonState,
    conn: &str,
    operator: String,
    instance: String,
) -> Option<Authority> {
    if !desktop_operator(st, &operator, &instance) {
        return None;
    }
    let primary = &st.router.get_agent(&operator)?.connection_id;
    if primary == conn
        || st.native_project_retries.contains_key(primary)
        || live_connection_identity(st, primary).as_ref()
            != Some(&(operator.clone(), instance.clone()))
    {
        return None;
    }
    let (Some(project), Some(known), false) = st.communication_projects.get(primary)? else {
        return None;
    };
    if project != known
        || project.host != st.presences.get(&instance)?.host
        || !std::path::Path::new(&project.root).is_absolute()
    {
        return None;
    }
    let scope = project_scope(project)?;
    Some(Authority {
        operator,
        instance,
        primary: primary.clone(),
        scope,
    })
}

fn limits_authority(
    st: &DaemonState,
    conn: &str,
    target: &bridget_transport::protocol::DesktopLimitTarget,
) -> Option<Authority> {
    let owner = verified_operator(st, conn, ClientCapability::DesktopLimitsReadV1)?;
    check_target(st, owner, target)
}

fn check_target(
    st: &DaemonState,
    owner: Authority,
    target: &bridget_transport::protocol::DesktopLimitTarget,
) -> Option<Authority> {
    if st.delegation_store.revoked_agent(&owner.operator).ok()?
        || st.delegation_store.revoked(&owner.instance).ok()?
        || st.operator_grants_in_progress.contains_key(&owner.operator)
    {
        return None;
    }
    if let bridget_transport::protocol::DesktopLimitTarget::Profile {
        profile,
        generation,
        address,
        revision,
        ..
    } = target
    {
        let inbox = PersonalInbox {
            binding: ProfileBinding {
                operator: &owner.operator,
                project: &owner.scope,
                profile,
                generation: *generation,
            },
            address,
            revision: *revision,
        };
        if !inbox.current(st.store.connection()).ok()? {
            return None;
        }
    }
    Some(owner)
}

// Un départ utilise la connexion de délégation. Vérifier le même titulaire,
// le même projet et le même reçu que pour la lecture des réglages.
pub(super) fn work_scope<'a>(
    st: &DaemonState,
    conn: &str,
    target: &'a bridget_transport::protocol::DesktopLimitTarget,
) -> Option<(String, &'a str, &'a str)> {
    let bridget_transport::protocol::DesktopLimitTarget::Profile {
        address,
        work: Some(work),
        ..
    } = target
    else {
        return None;
    };
    bridget_core::router::validate_agent_id(work).ok()?;
    let (operator, instance) = live_connection_identity(st, conn)?;
    let owner = bound_operator(st, conn, operator, instance)?;
    let checked = check_target(st, owner, target)?;
    Some((checked.scope, address, work))
}

// Les lectures lentes du fichier de configuration restent hors du verrou des
// remises. Ne rien publier si la liaison, le profil ou son projet a changé.
pub(super) fn limits(
    conn: &str,
    state: &Arc<Mutex<DaemonState>>,
    query: bridget_transport::protocol::DesktopLimitsQuery,
    path: Result<std::path::PathBuf, String>,
) -> DaemonToWrapper {
    let deny = |reason: &str| DaemonToWrapper::Nack {
        id: "desktop-limits".into(),
        reason: reason.into(),
    };
    let unverified = "Vérifiez la liaison du projet et le profil avant de consulter les limites.";
    let Some(before) = limits_authority(&state.lock().recover_poison(), conn, &query.target) else {
        return deny(unverified);
    };
    let Ok(path) = path else {
        return deny("Vérifiez le dossier de réglages du service avant de consulter les limites.");
    };
    let result = crate::instance_settings::limits::consult(&path, &before.scope, &query);
    if limits_authority(&state.lock().recover_poison(), conn, &query.target).as_ref()
        != Some(&before)
    {
        return deny(unverified);
    }
    match result {
        Ok(view) => DaemonToWrapper::DesktopLimitsResult { query, view },
        Err(reason) => deny(&reason),
    }
}

fn refuse(reason: &str) -> DaemonToWrapper {
    DaemonToWrapper::Nack {
        id: "desktop-address".into(),
        reason: reason.into(),
    }
}

pub(super) fn handle(
    conn: &str,
    state: &Arc<Mutex<DaemonState>>,
    request: DesktopAddressRequest,
) -> DaemonToWrapper {
    handle_with_clock(conn, state, request, unix_now_secs)
}

pub(super) fn handle_with_clock(
    conn: &str,
    state: &Arc<Mutex<DaemonState>>,
    request: DesktopAddressRequest,
    clock: impl Fn() -> i64,
) -> DaemonToWrapper {
    const UNVERIFIED: &str =
        "Vérifiez la liaison du Bureau avec le projet. L’adresse de ce profil reste inchangée.";
    const UNAVAILABLE: &str = "Consultez à nouveau le registre du projet avant de modifier cette adresse. Le registre est indisponible.";
    if let DesktopAddressOperation::Discussion { request: action } = &request.operation {
        use bridget_transport::protocol::{DesktopLimitTarget, HumanThreadViewAction as A};
        const DENIED: &str =
            "Ouvrez le fil depuis la conversation active du projet qui a lancé cet agent.";
        let st = state.lock().recover_poison();
        let Some(owner) = authority(&st, conn)
            .and_then(|owner| check_target(&st, owner, &DesktopLimitTarget::Project {}))
        else {
            return refuse(DENIED);
        };
        let agent = &request.profile;
        if request.generation != 0
            || !matches!(
                action,
                A::ListRecent { .. } | A::HistoryRecent { .. } | A::Show { .. }
            )
            || uuid::Uuid::parse_str(agent).is_err()
        {
            return refuse(DENIED);
        }
        let Some((_, instance)) = thread_wake_recipient(&st, agent) else {
            return refuse(DENIED);
        };
        let Some((_, operator)) =
            current_session(st.store.connection(), agent, &instance, &owner.scope)
        else {
            return refuse(DENIED);
        };
        if operator != owner.operator {
            return refuse(DENIED);
        }
        // La lecture humaine revérifie l'appartenance. Elle ne modifie ni le
        // curseur du membre ni la remise de ses sollicitations.
        let mut result = crate::threads::human_view(&st.store, agent, action);
        use bridget_transport::protocol::HumanThreadViewOutcome as O;
        if let O::Shown { members, .. } = &mut result.result {
            for member in members {
                if let Some(name) = work_display_name(&st, &member.agent_id) {
                    member.name = Some(name);
                }
            }
        }
        return DaemonToWrapper::HumanThreadViewResult { result };
    }
    let (before, path) = {
        let st = state.lock().recover_poison();
        let Some(proof) = authority(&st, conn) else {
            return refuse(UNVERIFIED);
        };
        (proof, st.db_path.clone())
    };
    // Ouvrir la base sans immobiliser les remises. Ne jamais attendre un autre écrivain
    // sous le verrou du relais et revalider la session avant toute lecture ou écriture.
    if matches!(
        request.operation,
        DesktopAddressOperation::ScheduleWake { .. }
            | DesktopAddressOperation::CancelWake { .. }
            | DesktopAddressOperation::CollectWake { .. }
            | DesktopAddressOperation::ConfirmWake { .. }
    ) {
        let now = clock();
        let timezone = crate::wake_schedules::timezone_fingerprint(now);
        let st = state.lock().recover_poison();
        if st.db_path != path || authority(&st, conn).as_ref() != Some(&before) {
            return refuse(UNVERIFIED);
        }
        return profile_wake(&st, &before, &request, clock(), timezone.ok()).unwrap_or_else(refuse);
    }
    if let DesktopAddressOperation::Pending { after } = &request.operation {
        if request.profile != before.operator
            || request.generation != 0
            || after
                .as_ref()
                .is_some_and(|id| bridget_core::router::validate_agent_id(id).is_err())
        {
            return refuse(UNVERIFIED);
        }
        let mut st = state.lock().recover_poison();
        if st.db_path != path || authority(&st, conn).as_ref() != Some(&before) {
            return refuse(UNVERIFIED);
        }
        let Ok(mut profiles) = pending(
            st.store.connection(),
            &before,
            after.as_deref().unwrap_or(""),
        ) else {
            return refuse(UNAVAILABLE);
        };
        // Abonnement et photographie sous le même verrou que l'admission.
        st.desktop_inboxes.insert(before.primary, before.scope);
        let more = profiles.len() > 16;
        profiles.truncate(16);
        return DaemonToWrapper::DesktopInboxProfiles { profiles, more };
    }
    if let DesktopAddressOperation::Collect { address, revision }
    | DesktopAddressOperation::Confirm {
        address, revision, ..
    } = &request.operation
    {
        let Ok(mut ledger) = crate::idempotency::IdempotencyStore::for_inbox(&path) else {
            return refuse(UNAVAILABLE);
        };
        let st = state.lock().recover_poison();
        if st.db_path != path || authority(&st, conn).as_ref() != Some(&before) {
            return refuse(UNVERIFIED);
        }
        let inbox = PersonalInbox {
            binding: ProfileBinding {
                operator: &before.operator,
                project: &before.scope,
                profile: &request.profile,
                generation: request.generation,
            },
            address,
            revision: *revision,
        };
        let now = unix_now_secs();
        let (packet, confirmed) = if let DesktopAddressOperation::Confirm { delivery, .. } =
            &request.operation
        {
            if Uuid::parse_str(delivery).is_err()
                || ledger.confirm_personal(inbox, delivery, now).is_err()
            {
                return refuse(
                    "Vérifiez le reçu du profil. Le service n’a pas confirmé le dépôt de ce message.",
                );
            }
            (None, Some(delivery.clone()))
        } else {
            let Ok((delivery, _notice)) = ledger.release_personal(inbox, now) else {
                return refuse(
                    "Vérifiez l’adresse, la version du profil et sa dernière remise. Aucun nouveau reçu.",
                );
            };

            let packet = if let Some(row) = delivery {
                let Ok(m) =
                    serde_json::from_slice::<bridget_core::BridgetMessage>(&row.message_bytes)
                else {
                    return refuse(UNAVAILABLE);
                };

                let parsed_envelope =
                    serde_json::from_slice::<serde_json::Value>(&row.message_bytes).ok();
                Some(bridget_transport::protocol::PersonalPacket {
                    return_address: parsed_envelope
                        .as_ref()
                        .and_then(|v| v["_desktop_return_address"].as_str().map(str::to_owned)),
                    self_wake: parsed_envelope
                        .as_ref()
                        .and_then(|v| v["_desktop_self_wake"].as_bool())
                        .unwrap_or(false),
                    delivery: row.delivery_id,
                    sender: m.from,
                    reference: m.id,
                    body: m.body,
                })
            } else {
                None
            };
            (packet, None)
        };
        return DaemonToWrapper::DesktopAddressResult {
            profile: request.profile.clone(),
            generation: request.generation,
            address: address.clone(),
            revision: *revision,
            archived: false,
            packet,
            confirmed,
        };
    }
    let Ok(mut store) = AgentProfileStore::open(&path) else {
        return refuse(UNAVAILABLE);
    };
    if store.no_wait().is_err() {
        return refuse(UNAVAILABLE);
    }
    let st = state.lock().recover_poison();
    if st.db_path != path || authority(&st, conn).as_ref() != Some(&before) {
        return refuse(UNVERIFIED);
    }
    let binding = ProfileBinding {
        operator: &before.operator,
        project: &before.scope,
        profile: &request.profile,
        generation: request.generation,
    };
    let result = match request.operation {
        DesktopAddressOperation::ScheduleWake { .. }
        | DesktopAddressOperation::CancelWake { .. }
        | DesktopAddressOperation::CollectWake { .. }
        | DesktopAddressOperation::ConfirmWake { .. }
        | DesktopAddressOperation::Discussion { .. }
        | DesktopAddressOperation::Pending { .. }
        | DesktopAddressOperation::Collect { .. }
        | DesktopAddressOperation::Confirm { .. } => {
            return refuse(UNVERIFIED);
        }
        DesktopAddressOperation::PublishContact {
            address,
            revision,
            display_name,
        } => {
            if claims_user_authority(&display_name) {
                return refuse("Choisissez un nom de profil distinct de l’utilisateur.");
            }
            store.publish_contact(
                binding,
                PersonalAddress {
                    address,
                    revision,
                    archived: false,
                },
                &display_name,
            )
        }
        DesktopAddressOperation::Reserve => store.reserve_personal_address(binding),
        DesktopAddressOperation::Read => store.personal_address(binding),
        DesktopAddressOperation::Archive { address, revision } => store.set_personal_archive(
            binding,
            &PersonalAddress {
                address,
                revision,
                archived: false,
            },
            true,
        ),
        DesktopAddressOperation::Restore { address, revision } => store.set_personal_archive(
            binding,
            &PersonalAddress {
                address,
                revision,
                archived: true,
            },
            false,
        ),
    };
    drop(st);
    match result {
        Ok(record) => DaemonToWrapper::DesktopAddressResult {
            profile: request.profile,
            generation: request.generation,
            address: record.address,
            revision: record.revision,
            archived: record.archived,
            packet: None,
            confirmed: None,
        },
        Err(AgentProfileError::RevisionConflict) => refuse(
            "Relisez le rattachement de ce profil. Le titulaire, le projet ou la version de l’adresse ne correspond plus.",
        ),
        Err(AgentProfileError::NotFound) => refuse(
            "Vérifiez ce profil dans son projet d’origine. Aucune adresse confirmée pour ce rattachement.",
        ),
        Err(AgentProfileError::Invalid("desktop_role_active")) => refuse(
            "Ce profil assure une suppléance. Retirez-la ou attendez son échéance avant d’archiver le profil. Le rattachement reste inchangé.",
        ),
        Err(AgentProfileError::Invalid(_)) => {
            refuse("Vérifiez l’identité du profil et sa version avant de demander une adresse.")
        }
        Err(_) => refuse(UNAVAILABLE),
    }
}

// Le signal est vide. Seule la liaison autorisée peut énumérer ses boîtes,
// sans les textes et sans parcours du journal des messages.
fn pending(
    db: &rusqlite::Connection,
    owner: &Authority,
    after: &str,
) -> rusqlite::Result<Vec<String>> {
    let mut statement = db.prepare(
        "SELECT a.profile_id FROM desktop_profile_addresses a
        WHERE a.operator_id=?1 AND a.project_id=?2 AND a.archived=0 AND a.profile_id>?3
        AND EXISTS(SELECT 1 FROM send_deliveries d WHERE d.recipient_agent=a.address
            AND d.phase IN ('held','dispatching') AND d.recipient_instance_id=
            'desktop-inbox:'||a.address||':'||a.generation||':'||a.revision)
        ORDER BY a.profile_id LIMIT 17",
    )?;
    statement
        .query_map(rusqlite::params![owner.operator, owner.scope, after], |r| {
            r.get(0)
        })?
        .collect()
}

// Une adresse de retour vient du reçu de la mission authentifiée, jamais
// du corps de la lettre. Un profil étranger ne peut pas lancer ce travail.
fn sender_mailbox(st: &DaemonState, conn: &str, operator: &str, scope: &str) -> Option<String> {
    use bridget_transport::protocol::{DesktopLimitTarget, NativeDelegationRequest};
    let (sender, instance) = live_connection_identity(st, conn)?;
    let task = st.delegation_store.for_child(&sender).ok()??;
    if task.owner != operator
        || task.child_instance.as_deref() != Some(&instance)
        || task.terminal()
    {
        return None;
    }
    let NativeDelegationRequest::Delegate { request_id, .. } = &task.request else {
        return None;
    };
    let receipt = st
        .delegation_store
        .auto_admission_receipt(operator, request_id)
        .ok()??;
    if receipt.task_id.as_deref() != Some(&task.task_id) {
        return None;
    }
    let NativeDelegationRequest::AutoDelegateV2(auto) =
        serde_json::from_slice(&receipt.canonical).ok()?
    else {
        return None;
    };
    let DesktopLimitTarget::Profile {
        profile,
        address,
        generation,
        revision,
        work: Some(_),
    } = auto.desktop_work?
    else {
        return None;
    };
    let source = PersonalInbox {
        binding: ProfileBinding {
            operator,
            project: scope,
            profile: &profile,
            generation,
        },
        address: &address,
        revision,
    };
    source
        .current(st.store.connection())
        .ok()?
        .then_some(address)
}

/// Atteste qu'un agent connecté appartient à un profil permanent actif du Bureau
/// via le reçu canonique `AutoDelegateV2.desktop_work`. Un sous-agent éphémère
/// ne possède jamais ce rattachement et retourne `None`.
pub(super) fn permanent_owner_for_agent(
    st: &DaemonState,
    agent: &str,
) -> Option<crate::store::wake_schedules::PermanentWakeOwner> {
    use bridget_transport::protocol::{DesktopLimitTarget, NativeDelegationRequest};
    let route = st.router.get_agent(agent)?;
    let (sender, instance) = live_connection_identity(st, &route.connection_id)?;
    if sender != agent {
        return None;
    }
    let task = st.delegation_store.for_child(agent).ok()??;
    if task.child_instance.as_deref() != Some(&instance) || task.terminal() {
        return None;
    }
    let NativeDelegationRequest::Delegate { request_id, .. } = &task.request else {
        return None;
    };
    let receipt = st
        .delegation_store
        .auto_admission_receipt(&task.owner, request_id)
        .ok()??;
    if receipt.task_id.as_deref() != Some(&task.task_id) {
        return None;
    }
    let NativeDelegationRequest::AutoDelegateV2(auto) =
        serde_json::from_slice(&receipt.canonical).ok()?
    else {
        return None;
    };
    let DesktopLimitTarget::Profile {
        profile,
        address,
        generation,
        revision,
        work: Some(_),
    } = auto.desktop_work?
    else {
        return None;
    };
    let project = agent_communication_project(st, agent)?;
    let scope = project_scope(&project)?;
    let inbox = PersonalInbox {
        binding: ProfileBinding {
            operator: &task.owner,
            project: &scope,
            profile: &profile,
            generation,
        },
        address: &address,
        revision,
    };
    if !inbox.current(st.store.connection()).ok()? {
        return None;
    }
    Some(crate::store::wake_schedules::PermanentWakeOwner {
        address,
        profile,
        operator_id: task.owner,
        project_id: scope,
        generation,
        revision,
    })
}

/// Retrouve le profil permanent du Bureau rattaché à une session `agent`,
/// qu'elle soit encore en ligne ou déjà endormie, tant que le profil n'est pas archivé.
pub(super) fn permanent_owner_for_session_any(
    st: &DaemonState,
    agent: &str,
) -> Option<crate::store::wake_schedules::PermanentWakeOwner> {
    use bridget_transport::protocol::{DesktopLimitTarget, NativeDelegationRequest};
    use rusqlite::OptionalExtension;
    if let Some(live) = permanent_owner_for_agent(st, agent) {
        return Some(live);
    }
    let task = st.delegation_store.for_child(agent).ok()??;
    let NativeDelegationRequest::Delegate { request_id, .. } = &task.request else {
        return None;
    };
    let receipt = st
        .delegation_store
        .auto_admission_receipt(&task.owner, request_id)
        .ok()??;
    if receipt.task_id.as_deref() != Some(&task.task_id) {
        return None;
    }
    let NativeDelegationRequest::AutoDelegateV2(auto) =
        serde_json::from_slice(&receipt.canonical).ok()?
    else {
        return None;
    };
    let DesktopLimitTarget::Profile {
        profile,
        address,
        generation,
        work: Some(_),
        ..
    } = auto.desktop_work?
    else {
        return None;
    };
    let (project_id, revision): (String, i64) = st
        .store
        .connection()
        .query_row(
            "SELECT project_id, revision FROM desktop_profile_addresses
             WHERE address=?1 AND operator_id=?2 AND profile_id=?3 AND generation=?4 AND archived=0",
            rusqlite::params![&address, &task.owner, &profile, generation],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .ok()??;
    Some(crate::store::wake_schedules::PermanentWakeOwner {
        address,
        profile,
        operator_id: task.owner,
        project_id,
        generation,
        revision,
    })
}

/// Redirige automatiquement un message direct envoyé par un agent pair vers
/// l'adresse de session technique d'un profil permanent du Bureau vers son
/// adresse permanente (`desktop-inbox`), afin que l'échange apparaisse toujours
/// dans le fil Bureau avec ses bulles Bridget, même si l'expéditeur s'est trompé
/// d'adresse ou si la session est en sommeil.
pub(super) fn redirect_session_to_mailbox(
    st: &DaemonState,
    conn: &str,
    message: &bridget_core::BridgetMessage,
) -> Result<Option<(String, MailRoute)>, (&'static str, String)> {
    if !matches!(
        message.origin,
        None | Some(bridget_core::MessageOrigin::Agent)
    ) || message.desktop_thread.is_some()
        || message.thread_notice.is_some()
        || message.delegated_origin.is_some()
        || !matches!(
            message.intent,
            None | Some(bridget_core::MessageIntent::QueueOnly)
        )
    {
        return Ok(None);
    }
    let Some((sender, _)) = live_connection_identity(st, conn) else {
        return Ok(None);
    };
    if sender != message.from || sender == message.to || Uuid::parse_str(&sender).is_err() {
        return Ok(None);
    }
    let Some(perm) = permanent_owner_for_session_any(st, &message.to) else {
        return Ok(None);
    };
    // Ne jamais rediriger le Bureau lui-même ni une boucle vers la même boîte.
    if sender == perm.operator_id || sender == perm.address {
        return Ok(None);
    }
    // Conserver en direct les échanges hiérarchiques parent <-> sous-agent.
    if st
        .delegation_store
        .for_child(&sender)
        .ok()
        .flatten()
        .is_some_and(|t| t.owner == message.to)
        || st
            .delegation_store
            .for_child(&message.to)
            .ok()
            .flatten()
            .is_some_and(|t| t.owner == sender)
    {
        return Ok(None);
    }
    let Some(source) = connection_communication_project(st, conn) else {
        return Ok(None);
    };
    let Some(scope) = project_scope(&source) else {
        return Ok(None);
    };
    if scope != perm.project_id && message.cross_project_reason.is_none() {
        return Ok(None);
    }
    let inbox = PersonalInbox {
        binding: ProfileBinding {
            operator: &perm.operator_id,
            project: &perm.project_id,
            profile: &perm.profile,
            generation: perm.generation,
        },
        address: &perm.address,
        revision: perm.revision,
    };
    let instance = inbox.instance();
    if crate::agent_profile::personal::delivery_blocked(
        st.store.connection(),
        &perm.address,
        &instance,
    )
    .unwrap_or(true)
    {
        if st.router.get_agent(&message.to).is_some() {
            return Ok(None);
        }
        return Err((
            "personal_inbox_pending",
            "Vérifiez le reçu du message précédent pour ce profil. Une ancienne remise reste en attente ou sans confirmation. Aucun nouveau dépôt. Conservez cette demande et sa clé jusqu’à résolution. Les autres profils restent accessibles.".into(),
        ));
    }
    let notify = desktop_inbox_notify_conn(st, &perm.operator_id, &perm.project_id);
    let wants_reply =
        message.reply || message.references.as_slice() == [crate::communication::PROFILE_REQUEST];
    let return_address =
        if wants_reply && scope == perm.project_id && message.cross_project_reason.is_none() {
            sender_mailbox(st, conn, &perm.operator_id, &perm.project_id)
                .filter(|addr| addr != &perm.address)
                .or_else(|| Some(sender.clone()))
        } else {
            None
        };
    Ok(Some((
        perm.address,
        MailRoute {
            same_project: scope == perm.project_id,
            instance,
            notify,
            return_address,
        },
    )))
}

pub(super) fn desktop_inbox_notify_conn(
    st: &DaemonState,
    operator: &str,
    project_id: &str,
) -> Option<String> {
    st.router
        .get_agent(operator)
        .map(|a| &a.connection_id)
        .filter(|primary| {
            st.desktop_inboxes.get(*primary).map(String::as_str) == Some(project_id)
                && !st.native_project_retries.contains_key(*primary)
                && live_connection_identity(st, primary).is_some_and(|(id, instance)| {
                    id == operator && desktop_operator(st, &id, &instance)
                })
        })
        .cloned()
}

// La portée d'une connexion change à la reprise. Retrouver un dépôt déjà
// effectué, uniquement pour le même expéditeur authentifié et la même boîte.
// Le canon sera comparé par reserve avant toute réponse, comme au premier tour.
pub(super) fn previous_scope(
    db: &rusqlite::Connection,
    sender: &str,
    target: &str,
    key: &str,
) -> rusqlite::Result<Option<String>> {
    use rusqlite::OptionalExtension;
    db.query_row("SELECT issuer_scope FROM send_deliveries WHERE recipient_agent=?1 AND idempotency_key=?2
        AND recipient_instance_id LIKE 'desktop-inbox:%' AND json_extract(CAST(message_bytes AS TEXT),'$.from')=?3
        ORDER BY queue_rank LIMIT 1", rusqlite::params![target,key,sender], |r|r.get(0)).optional()
}

// Seule l'absence de route de session permet de chercher une boîte. Aucun
// identifiant technique du titulaire ne devient destinataire du message.
pub(super) struct MailRoute {
    pub(super) same_project: bool,
    pub(super) return_address: Option<String>,
    pub(super) instance: String,
    pub(super) notify: Option<String>,
}

pub(super) fn route(
    st: &DaemonState,
    conn: &str,
    message: &bridget_core::BridgetMessage,
) -> Result<Option<MailRoute>, (&'static str, String)> {
    use rusqlite::OptionalExtension;
    let unavailable = || {
        ("personal_inbox_unavailable",
      "Vérifiez le rattachement de ce destinataire. La boîte n’a pas pu être vérifiée pour cet envoi.".to_string())
    };
    let row = st
        .store
        .connection()
        .query_row(
            "SELECT operator_id,project_id,profile_id,generation,revision,archived
       FROM desktop_profile_addresses WHERE address=?1",
            [&message.to],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, bool>(5)?,
                ))
            },
        )
        .optional()
        .map_err(|_| unavailable())?;
    let Some((operator, project, profile, generation, revision, archived)) = row else {
        return Ok(None);
    };
    if archived {
        return Err((
            "recipient_unavailable",
            "Rouvrez le profil archivé avant de lui écrire. Cet envoi n’a pas été déposé.".into(),
        ));
    }
    let Some((sender, _)) = live_connection_identity(st, conn) else {
        return Err(unavailable());
    };
    if sender != message.from || sender == message.to || Uuid::parse_str(&sender).is_err() {
        return Err(unavailable());
    }
    let request = message.references.as_slice() == [crate::communication::PROFILE_REQUEST];
    let peer_sender = sender != operator;
    if (message.reply || message.in_reply_to.is_some()) && !peer_sender
        || message.desktop_thread.is_some()
        || message.thread_notice.is_some()
        || message.delegated_origin.is_some()
        || (!message.references.is_empty() && !request)
        || !matches!(
            message.intent,
            None | Some(bridget_core::MessageIntent::QueueOnly)
        )
    {
        return Err((
            "intent_not_permitted",
            "Vérifiez la cible dans bridget_who par name. Sur mailboxes[].address, queue dépose un message simple sans réveil, request demande une réponse dans le même projet. La boîte refuse information, réservé au journal d’un agent. Pour un avis passif, gardez information sur une session connue ou utilisez un fil existant avec notify=[]. Aucun dépôt pour cette demande. Gardez ce refus sans renvoi automatique. Les autres travaux autorisés peuvent continuer.".into(),
        ));
    }
    let source = connection_communication_project(st, conn).ok_or_else(unavailable)?;
    let scope = project_scope(&source).ok_or_else(unavailable)?;
    if scope != project && message.cross_project_reason.is_none() {
        return Err((
            "cross_project_reason_required",
            "Indiquez le motif de cet échange entre deux projets. Ce message n’a pas été déposé."
                .into(),
        ));
    }
    let wants_reply = request || (peer_sender && message.reply);
    let return_address = if wants_reply {
        let denied = || {
            ("intent_not_permitted","Une demande de réponse exige deux profils permanents distincts du même Bureau et du même projet. Consultez bridget_who par nom. Aucun réveil demandé.".to_string())
        };
        if scope != project || message.cross_project_reason.is_some() {
            return Err(denied());
        }
        let published = st
            .store
            .connection()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM desktop_contacts WHERE address=?1 AND generation=?2 AND revision=?3)",
                rusqlite::params![message.to, generation, revision],
                |r| r.get::<_, bool>(0),
            )
            .map_err(|_| unavailable())?;
        if !published && !peer_sender {
            return Err(denied());
        }
        let source = sender_mailbox(st, conn, &operator, &project)
            .or_else(|| peer_sender.then(|| sender.clone()))
            .ok_or_else(denied)?;
        if source == message.to {
            return Err(denied());
        }
        Some(source)
    } else {
        None
    };
    let notify = st
        .router
        .get_agent(&operator)
        .map(|a| &a.connection_id)
        .filter(|primary| {
            st.desktop_inboxes.get(*primary) == Some(&project)
                && !st.native_project_retries.contains_key(*primary)
                && live_connection_identity(st, primary).is_some_and(|(id, instance)| {
                    id == operator && desktop_operator(st, &id, &instance)
                })
        })
        .cloned();
    let inbox = PersonalInbox {
        binding: ProfileBinding {
            operator: &operator,
            project: &project,
            profile: &profile,
            generation,
        },
        address: &message.to,
        revision,
    };
    let instance = inbox.instance();
    if crate::agent_profile::personal::delivery_blocked(
        st.store.connection(),
        &message.to,
        &instance,
    )
    .map_err(|_| unavailable())?
    {
        return Err((
            "personal_inbox_pending",
            "Vérifiez le reçu du message précédent pour ce profil. Une ancienne remise reste en attente ou sans confirmation. Aucun nouveau dépôt. Conservez cette demande et sa clé jusqu’à résolution. Les autres profils restent accessibles.".into(),
        ));
    }
    Ok(Some(MailRoute {
        same_project: scope == project,
        instance,
        notify,
        return_address,
    }))
}

// Le maître reste seul responsable du calendrier et des budgets. Le Bureau
// doit encore retrouver une autorisation locale avant d'utiliser la consigne.
fn profile_wake(
    st: &DaemonState,
    owner: &Authority,
    request: &DesktopAddressRequest,
    now: i64,
    timezone: Option<String>,
) -> Result<DaemonToWrapper, &'static str> {
    use crate::wake_schedules::{WakePhase, WakeSchedule};
    use bridget_transport::protocol::{DesktopAddressOperation as Op, WakeCadence, WakeTarget};
    const REFUSED: &str =
        "Relisez le rappel et le titulaire de cette adresse. La demande n’est pas confirmée.";
    const STORAGE: &str = "Le registre des rappels est indisponible. Conservez la référence avant toute vérification.";
    let (address, revision, id) = match &request.operation {
        Op::ScheduleWake {
            address,
            revision,
            schedule,
            ..
        }
        | Op::CancelWake {
            address,
            revision,
            schedule,
            ..
        }
        | Op::CollectWake {
            address,
            revision,
            schedule,
        }
        | Op::ConfirmWake {
            address,
            revision,
            schedule,
        } => (address, *revision, schedule),
        _ => return Err(REFUSED),
    };
    let grant = PersonalInbox {
        binding: ProfileBinding {
            operator: &owner.operator,
            project: &owner.scope,
            profile: &request.profile,
            generation: request.generation,
        },
        address,
        revision,
    };
    let db = st.store.connection();
    if crate::threads::canonical_uuid(id).as_deref() != Some(id.as_str())
        || !grant.current(db).map_err(|_| STORAGE)?
    {
        return Err(REFUSED);
    }
    let project = st
        .communication_projects
        .get(&owner.primary)
        .and_then(|p| p.0.clone())
        .ok_or(REFUSED)?;
    let target = WakeTarget::Agent {
        id: address.clone(),
    };
    let result = |due, status: &str, label| DaemonToWrapper::DesktopWakeResult {
        profile: request.profile.clone(),
        generation: request.generation,
        address: address.clone(),
        revision,
        schedule: id.clone(),
        due,
        status: status.to_owned(),
        label,
    };
    let available = || -> Result<bool, &'static str> {
        let control = crate::referent_control::read(db).map_err(|_| STORAGE)?;
        Ok(matches!(
            crate::referent_control::admit_autonomous_effect(
                crate::referent_control::AutonomousEffect::ScheduledWake,
                &control
            ),
            crate::referent_control::Admission::Admitted
        ) && !crate::agent_tracking::dormant(db, address).map_err(|_| STORAGE)?
            && !crate::agent_tracking::dormant(db, &owner.operator).map_err(|_| STORAGE)?)
    };
    let previous = st.store.wake_schedule(id).map_err(|_| STORAGE)?;
    if let Op::ScheduleWake { due, label, .. } = &request.operation {
        if label.trim().is_empty()
            || label.trim() != label
            || label.len() > 2048
            || *due <= now
            || *due >= i64::MAX - 601
            || !available()?
        {
            return Err(REFUSED);
        }
        if let Some(s) = previous {
            if s.owner != owner.operator
                || s.owner_project.as_ref() != Some(&project)
                || s.target != target
                || s.next_at != *due
                || s.label != *label
                || !st.store.wake_profile_current(&s).map_err(|_| STORAGE)?
            {
                return Err(REFUSED);
            }
        } else {
            let schedule = WakeSchedule {
                schedule_id: id.clone(),
                owner: owner.operator.clone(),
                owner_project: Some(project),
                owner_native: None,
                target,
                cadence: WakeCadence::Interval {
                    seconds: i64::MAX as u64 / 2,
                },
                label: label.clone(),
                anchor_at: now,
                next_at: *due,
                timezone: timezone.ok_or(STORAGE)?,
                next_calendar_date: None,
                previous_calendar_date: None,
                occurrence: None,
                cancelled_at: None,
                probe: None,
                watch: None,
                last_probe_digest: None,
                last_probe_exit: None,
                last_probe_at: None,
                last_wake_at: None,
                last_activity_at: Some(now),
                last_path_digest: None,
                probe_suppressed_count: 0,
            };
            let (max_per_author, max_total) =
                match crate::instance_settings::default_settings_path() {
                    Ok(path) => (
                        crate::instance_settings::limits::effective_limit(
                            &path,
                            None,
                            crate::instance_settings::limits::Rule::WakesPerAuthor,
                        )
                        .unwrap_or(Some(16))
                        .map(|v| v as i64),
                        crate::instance_settings::limits::effective_limit(
                            &path,
                            None,
                            crate::instance_settings::limits::Rule::WakesTotal,
                        )
                        .unwrap_or(Some(128))
                        .map(|v| v as i64),
                    ),
                    Err(_) => (Some(16), Some(128)),
                };
            st.store
                .insert_bound_wake_with_limits(
                    &schedule,
                    Some(Some(*due)),
                    Some(grant),
                    max_per_author,
                    max_total,
                )
                .map_err(|e| match e {
                    crate::store::StoreError::Invariant("schedule_limit") => {
                        "La limite de rappels est atteinte. Vérifiez les rappels actifs avant un autre départ."
                    }
                    _ => STORAGE,
                })?;
        }
        return Ok(result(*due, "scheduled", None));
    }
    let s = previous.ok_or(REFUSED)?;
    if s.owner != owner.operator || s.owner_project.as_ref() != Some(&project) || s.target != target
    {
        return Err(REFUSED);
    }
    let limit = st
        .store
        .wake_limit(&s, now)
        .map_err(|_| STORAGE)?
        .ok_or(REFUSED)?;
    let due = limit.once_at.ok_or(REFUSED)?;
    let confirming = matches!(request.operation, Op::ConfirmWake { .. });
    if !st.store.wake_is_profile(id).map_err(|_| STORAGE)? {
        return Err(REFUSED);
    }
    if let Op::CancelWake { due: expected, .. } = &request.operation {
        // Même titulaire et même révision, même occurrence future. Une réponse
        // perdue peut être relue même après échéance, sans réouvrir la garde.
        let mut original = s.clone();
        original.cancelled_at = None;
        if due != *expected
            || s.occurrence.is_some()
            || !st
                .store
                .wake_profile_current(&original)
                .map_err(|_| STORAGE)?
        {
            return Err(REFUSED);
        }
        if s.cancelled_at.is_none() {
            if now >= due {
                return Err(REFUSED);
            }
            st.store
                .cancel_wake_schedule(Some(&owner.operator), id, now)
                .map_err(|_| STORAGE)?;
        }
        return Ok(result(due, "cancelled", None));
    }
    if s.occurrence
        .as_ref()
        .is_some_and(|w| w.phase == WakePhase::Confirmed)
    {
        // Une clôture automatique ne retire pas un reçu acquis. Une autre
        // révision du titulaire ne peut jamais le réclamer.
        let mut original = s.clone();
        original.cancelled_at = None;
        if !st
            .store
            .wake_profile_current(&original)
            .map_err(|_| STORAGE)?
        {
            return Err(REFUSED);
        }
        return Ok(result(due, "confirmed", None));
    }
    if !st.store.wake_profile_current(&s).map_err(|_| STORAGE)? || now >= due.saturating_add(600) {
        return if confirming {
            Err(REFUSED)
        } else {
            Ok(result(due, "closed", None))
        };
    }
    let Some(w) = &s.occurrence else {
        return if confirming {
            Err(REFUSED)
        } else {
            Ok(result(due, "pending", None))
        };
    };
    if w.phase.terminal() || now < due {
        return if confirming {
            Err(REFUSED)
        } else {
            Ok(result(due, "closed", None))
        };
    }
    let settle = |phase| {
        st.store
            .settle_wake_occurrence(id, &w.id, phase, s.next_at, None)
            .map_err(|_| STORAGE)
    };
    if confirming {
        if limit.paused
            || !available()?
            || w.phase != WakePhase::DispatchingAgent
            || !settle(WakePhase::Confirmed)?
        {
            return Err(REFUSED);
        }
        return Ok(result(due, "confirmed", None));
    }
    if limit.paused || !available()? {
        return Ok(result(due, "pending", None));
    }
    if w.phase != WakePhase::DispatchingAgent && !settle(WakePhase::DispatchingAgent)? {
        return Err(REFUSED);
    }
    Ok(result(due, "ready", Some(s.label.clone())))
}

// L'adresse du profil ne désigne jamais un processus. Seul le Bureau titulaire
// peut retirer l'occurrence par le protocole authentifié.
pub(super) fn wake_guard(
    st: &DaemonState,
    s: &crate::wake_schedules::WakeSchedule,
) -> Result<(), &'static str> {
    let bridget_transport::protocol::WakeTarget::Agent { id } = &s.target else {
        return Err("target_unknown");
    };
    let route = st.router.get_agent(&s.owner).ok_or("owner_unavailable")?;
    let (operator, instance) =
        live_connection_identity(st, &route.connection_id).ok_or("owner_unavailable")?;
    if operator != s.owner
        || !desktop_operator(st, &operator, &instance)
        || agent_communication_project(st, &operator) != s.owner_project
        || !st
            .store
            .wake_profile_current(s)
            .map_err(|_| "storage_unavailable")?
    {
        return Err("owner_unavailable");
    }
    for target in [id, &operator] {
        if crate::agent_tracking::dormant(st.store.connection(), target)
            .map_err(|_| "tracking_storage_unavailable")?
        {
            return Err("agent_dormant");
        }
    }
    Ok(())
}

pub(super) fn holds_wake(
    st: &DaemonState,
    id: &str,
    now: i64,
) -> Result<bool, crate::store::StoreError> {
    use crate::wake_schedules::WakePhase;
    if !st.store.wake_is_profile(id)? {
        return Ok(false);
    }
    let Some(s) = st.store.wake_schedule(id)? else {
        return Ok(true);
    };
    let valid = st.store.wake_profile_current(&s)?;
    let Some(w) = s.occurrence.as_ref().filter(|w| !w.phase.terminal()) else {
        if !valid && s.cancelled_at.is_none() {
            st.store.cancel_wake_schedule(Some(&s.owner), id, now)?;
        }
        return Ok(!valid);
    };
    if !valid || now >= w.grace_until {
        let phase = if w.phase == WakePhase::DispatchingAgent {
            WakePhase::OutcomeUnknown
        } else if !valid {
            WakePhase::OwnerUnavailable
        } else {
            WakePhase::MissedBeforeDeparture
        };
        st.store
            .settle_wake_occurrence(id, &w.id, phase, s.next_at, None)?;
    }
    Ok(true)
}

#[test]
fn desktop362_personal_replay_across_instances_is_limited_to_the_sender_and_mailbox() {
    let db = rusqlite::Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE send_deliveries(queue_rank INTEGER PRIMARY KEY,issuer_scope TEXT,recipient_agent TEXT,idempotency_key TEXT,recipient_instance_id TEXT,message_bytes BLOB);
        INSERT INTO send_deliveries VALUES(1,'first','target','key','desktop-inbox:target:0:1',CAST(json_object('from','sender') AS BLOB));").unwrap();
    assert_eq!(
        previous_scope(&db, "sender", "target", "key")
            .unwrap()
            .as_deref(),
        Some("first")
    );
    for (from, to, key) in [
        ("other", "target", "key"),
        ("sender", "other", "key"),
        ("sender", "target", "new"),
    ] {
        assert!(previous_scope(&db, from, to, key).unwrap().is_none());
    }
}
// Seul le nom d'une session déjà visible dans l'annuaire est complété.
// L'adresse de la boîte reste privée au projet. La session conserve son UUID.
pub(super) fn session_label(
    db: &rusqlite::Connection,
    child: &str,
    instance: &str,
    scope: &str,
    display: &str,
) -> Option<String> {
    if display != "Agent"
        && !display
            .strip_prefix("Agent (")?
            .strip_suffix(')')?
            .parse::<u64>()
            .is_ok_and(|n| n > 0)
    {
        return None;
    }
    current_session(db, child, instance, scope).map(|row| row.0)
}

// Une adresse de profil seule ne permet jamais de lire les fils d'un autre
// agent. Le reçu de la session doit encore appartenir à la liaison du projet.
fn current_session(
    db: &rusqlite::Connection,
    child: &str,
    instance: &str,
    scope: &str,
) -> Option<(String, String)> {
    // Recherche indexée par enfant, puis par titulaire et demande.
    db.prepare_cached(
        "SELECT c.display_name, r.owner FROM native_delegations n
         JOIN auto_admission_receipts r ON r.owner=json_extract(n.payload,'$.owner')
            AND r.request_id=n.request_id AND r.task_id=n.task_id AND r.state='admitted'
         JOIN desktop_profile_addresses a
            ON a.address=json_extract(CAST(r.canonical AS TEXT),'$.desktop_work.address')
            AND a.operator_id=r.owner AND a.project_id=?3 AND a.archived=0
            AND a.profile_id=json_extract(CAST(r.canonical AS TEXT),'$.desktop_work.profile')
            AND a.generation=json_extract(CAST(r.canonical AS TEXT),'$.desktop_work.generation')
            AND a.revision=json_extract(CAST(r.canonical AS TEXT),'$.desktop_work.revision')
         JOIN desktop_contacts c ON c.address=a.address
            AND c.generation=a.generation AND c.revision=a.revision
         WHERE json_extract(n.payload,'$.child')=?1
            AND json_extract(n.payload,'$.child_instance')=?2
            AND coalesce(json_extract(n.payload,'$.cleanup_done'),0)=0
            AND json_extract(CAST(r.canonical AS TEXT),'$.desktop_work.level')='profile'
            AND json_extract(CAST(r.canonical AS TEXT),'$.desktop_work.work') IS NOT NULL",
    )
    .ok()?
    .query_row([child, instance, scope], |r| Ok((r.get(0)?, r.get(1)?)))
    .ok()
}

#[test]
fn nom_session_bureau_exige_le_recu_courant() {
    let db = rusqlite::Connection::open_in_memory().unwrap();
    db.execute_batch(r#"
        CREATE TABLE native_delegations(task_id, request_id, payload);
        CREATE TABLE auto_admission_receipts(owner,request_id,task_id,state,canonical);
        CREATE TABLE desktop_profile_addresses(address,operator_id,project_id,archived,profile_id,generation,revision);
        CREATE TABLE desktop_contacts(address,generation,revision,display_name);
        INSERT INTO native_delegations VALUES('t','r','{"owner":"op","child":"c","child_instance":"i","state":"result_available"}');
        INSERT INTO auto_admission_receipts VALUES('op','r','t','admitted','{"desktop_work":{"address":"a","profile":"p","generation":2,"revision":3,"level":"profile","work":"w"}}');
        INSERT INTO desktop_profile_addresses VALUES('a','op','projet',0,'p',2,3);
        INSERT INTO desktop_contacts VALUES('a',2,3,'Jack');
    "#).unwrap();
    let label = |instance, scope, name| session_label(&db, "c", instance, scope, name);
    let read = || label("i", "projet", "Agent (42)");
    assert_eq!(
        current_session(&db, "c", "i", "projet"),
        Some(("Jack".into(), "op".into()))
    );
    assert_eq!(current_session(&db, "c", "ancienne", "projet"), None);
    assert_eq!(read().as_deref(), Some("Jack"));
    assert_eq!(label("i", "autre", "Agent"), None);
    assert_eq!(label("ancien", "projet", "Agent"), None);
    assert_eq!(label("i", "projet", "Paul"), None);
    for change in [
        "UPDATE desktop_profile_addresses SET archived=1",
        "UPDATE desktop_profile_addresses SET operator_id='autre'",
        "UPDATE desktop_profile_addresses SET generation=3",
        "UPDATE desktop_contacts SET revision=4",
        "UPDATE auto_admission_receipts SET task_id='autre'",
        "UPDATE native_delegations SET payload=json_set(payload,'$.cleanup_done',1)",
    ] {
        db.execute_batch("SAVEPOINT change").unwrap();
        db.execute_batch(change).unwrap();
        assert_eq!(read(), None, "{change}");
        db.execute_batch("ROLLBACK TO change; RELEASE change")
            .unwrap();
    }
}
