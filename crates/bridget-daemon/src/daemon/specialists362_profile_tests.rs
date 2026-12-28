use super::super::super::{
    CLIENT_CONTRACT_VERSION, ChannelReport, ClientCapability, NegotiatedClient, PresenceMode,
    desktop_address, execute_controls, handle_delivery_ack, handle_register_with_channel,
    scheduled_wakes_tick,
};
use super::*;
use crate::agent_profile::personal::{ProfileBinding, project_scope};
use bridget_transport::protocol::{
    CommunicationProject, DesktopAddressOperation as Op, DesktopAddressRequest,
};

fn register_desktop(
    st: &mut DaemonState,
    place: &CommunicationProject,
) -> std::io::BufReader<std::os::unix::net::UnixStream> {
    let (writer, reader) = super::super::super::presence_tests::control_socket("362-operator");
    st.connections.insert("desktop-role".into(), writer);
    let registered = handle_register_with_channel(
        "desktop-role",
        2,
        "fixture".into(),
        THIRD362.into(),
        Some(place.host.clone()),
        Some("acp".into()),
        ChannelReport::Known("unix".into()),
        Some(PresenceMode::Cli),
        None,
        Some("test".into()),
        Some(Uuid::new_v4().to_string()),
        None,
        false,
        Some(false),
        st,
        false,
    );
    assert!(
        matches!(registered, DaemonToWrapper::Registered { .. }),
        "{registered:?}"
    );
    let instance = st.conn_instances["desktop-role"].clone();
    let presence = st.presences.get_mut(&instance).unwrap();
    presence.transport = "operator".into();
    presence.agent_type = "operator".into();
    st.communication_projects.insert(
        "desktop-role".into(),
        (Some(place.clone()), Some(place.clone()), false),
    );
    st.conn_names.insert("aux-role".into(), THIRD362.into());
    st.conn_instances
        .insert("aux-role".into(), instance.clone());
    st.auxiliary_connections.insert("aux-role".into());
    st.client_negotiations.insert(
        "aux-role".into(),
        NegotiatedClient {
            version: CLIENT_CONTRACT_VERSION,
            issuer_scope: crate::communication::issuer_scope(&instance),
            capabilities: vec![ClientCapability::DesktopAddressV1],
        },
    );
    reader
}

#[test]
fn desktop362_role_profile_binding_survives_restart_and_returns_to_holder() {
    use super::super::super::presence_tests as fixtures;
    let (mut st, config) = fixtures::state_with_registered_agent("362-profile");
    let place = CommunicationProject {
        host: "macbook".into(),
        root: "/test/profil/.git".into(),
    };
    let project = project_identity(&st, &place);
    let scope = project_scope(&place).unwrap();
    let bind = |st: &mut DaemonState| {
        let (writer, reader) = fixtures::control_socket("362-profile");
        st.connections.insert("conn-1".into(), writer);
        st.communication_projects.insert(
            "conn-1".into(),
            (Some(place.clone()), Some(place.clone()), false),
        );
        reader
    };
    let mut child = bind(&mut st);
    let operator = register_desktop(&mut st, &place);
    let profile_id = Uuid::new_v4().to_string();
    let binding = ProfileBinding {
        operator: THIRD362,
        project: &scope,
        profile: &profile_id,
        generation: 1,
    };
    let mut store = profiles(&st).unwrap();
    store.ensure_agent_ids([THIRD362]).unwrap();
    let address = store.reserve_personal_address(binding).unwrap();
    let original_profile = Uuid::new_v4().to_string();
    let original_binding = ProfileBinding {
        profile: &original_profile,
        ..binding
    };
    let original = store.reserve_personal_address(original_binding).unwrap();
    assert_ne!(original.address, address.address);
    let now = unix_timestamp();
    let command = |v| serde_json::from_value::<SpecialistRequest>(v).unwrap();
    store
        .specialist_apply(&profile(&profile_id), &human(), now)
        .unwrap();
    for q in [
        json!({"version":1,"action":"approve_revision","request_id":"approve","profile_id":profile_id,"revision":1}),
        json!({"version":1,"action":"activate","request_id":"activate","profile_id":profile_id,"profile_revision":1,
            "specialist_agent_id":AGENT,"scope":{"projects":[project]},"expected_revision":0,"durable":true,"auto_start":false}),
    ] {
        store.specialist_apply(&command(q), &human(), now).unwrap();
    }
    let before = store.get_specialist(AGENT).unwrap().unwrap();
    let holder = SpecialistPrincipal {
        agent_id: Some(SECOND362.into()),
        human_approval_ref: None,
        allowed_projects: vec![project.clone()],
    };
    store.specialist_apply(&command(json!({"version":1,"action":"declare_roles","request_id":"holder","expected_revision":0,
        "roles":[{"role_id":"recherche","label":"Recherche","scope":{"projects":[project]}}]})),&holder,now).unwrap();
    store.specialist_apply(&command(json!({"version":1,"action":"designate_role","request_id":"official","specialist_agent_id":SECOND362,
        "role_id":"recherche","official":true})),&human(),now).unwrap();
    let assign = json!({"version":1,"action":"set_role_substitute","request_id":"shift","project_id":project,
        "role_id":"recherche","specialist_agent_id":SECOND362,"substitute_agent_id":AGENT,"expected_revision":0,"expires_at":now+600,
        "desktop_profile":{"profile_id":profile_id,"address":address.address,"generation":1,"revision":address.revision}});
    let call = |st: &mut DaemonState, v| {
        let mut controls = vec![];
        let result = apply(st, "control", &command(v), &human(), &mut controls);
        if result.is_err() {
            assert!(controls.is_empty());
        }
        assert!(execute_controls(controls).is_empty());
        result
    };
    for (field, wrong) in [
        ("profile_id", json!(THIRD362)),
        ("address", json!(SECOND362)),
        ("generation", json!(0)),
        ("revision", json!(2)),
    ] {
        let mut bad = assign.clone();
        bad["desktop_profile"][field] = wrong;
        assert!(call(&mut st, bad).is_err());
    }
    call(&mut st, assign.clone()).unwrap();
    assert!(store.set_personal_archive(binding, &address, true).is_err());
    let ask = |id: &str| {
        json!({"version":1,"action":"request_role","distribution":"function","request_id":id,
        "project_id":project,"role_id":"recherche","task":format!("Examen {id}")})
    };
    let receipt = call(&mut st, ask("avant")).unwrap();
    assert_eq!(receipt["status"], "submitted", "{receipt}");
    assert_eq!(receipt["specialist_agent_id"], AGENT);
    assert_eq!(
        receipt["function_assignment"]["desktop_profile_bound"],
        true
    );
    assert!(!receipt.to_string().contains(&address.address));
    // Seule la trame arrivée sur le bon canal autorise le destinataire fictif
    // à répondre. Le reçu d'admission du maître ne prouve pas cette lecture.
    let answer = |st: &mut DaemonState,
                  reader: &mut std::io::BufReader<std::os::unix::net::UnixStream>,
                  conn: &str,
                  agent: &str,
                  receipt: &Value,
                  task: &str| {
        let frame = fixtures::read_control(reader);
        let DaemonToWrapper::DeliverIdempotent {
            delivery_id,
            recipient_instance_id,
            delivery_generation,
            message: incoming,
            ..
        } = frame
        else {
            panic!("demande de fonction attendue sur le canal du destinataire")
        };
        assert_eq!(recipient_instance_id, st.conn_instances[conn]);
        assert_eq!(incoming.to, agent);
        assert!(incoming.reply);
        assert!(incoming.body.contains(task));
        assert_eq!(
            incoming.id,
            receipt["native_submission_id"].as_str().unwrap()
        );
        assert!(handle_delivery_ack(conn, delivery_id, delivery_generation, st).is_none());
        let mut message = bridget_core::BridgetMessage::new(agent, "human", "Examen terminé");
        message.in_reply_to = Some(incoming.id);
        assert!(capture_human_reply(st, conn, &message).unwrap());
        message.id
    };
    let first_id = answer(
        &mut st,
        &mut child,
        "conn-1",
        AGENT,
        &receipt,
        "Examen avant",
    );
    // Le rappel appartient au même profil que le spécialiste habilité.
    // Il doit survivre au changement d'instance sans migrer vers le titulaire.
    let schedule = Uuid::new_v4().to_string();
    let due = now + 120;
    let wake = |state: &Arc<Mutex<DaemonState>>, operation, at| {
        desktop_address::handle_with_clock(
            "aux-role",
            state,
            DesktopAddressRequest {
                profile: profile_id.clone(),
                generation: 1,
                operation,
            },
            || at,
        )
    };
    let state = Arc::new(Mutex::new(st));
    let created = wake(
        &state,
        Op::ScheduleWake {
            address: address.address.clone(),
            revision: address.revision,
            schedule: schedule.clone(),
            due,
            label: "Préparer le dossier".into(),
        },
        now,
    );
    assert!(
        matches!(&created,DaemonToWrapper::DesktopWakeResult{status,schedule:id,..}
        if status=="scheduled" && id==&schedule),
        "{created:?}"
    );
    let mut st = Arc::into_inner(state).unwrap().into_inner().unwrap();
    let root = st.fixture_root.take().unwrap();
    let previous = st.instance_id.clone();
    drop((child, operator, store, st));
    let (mut st, _) = fixtures::state_with_registered_agent_configured("362-return", |c| {
        c.db_path = config.db_path.clone()
    });
    assert_ne!(previous, st.instance_id);
    let mut child = bind(&mut st);
    let operator = register_desktop(&mut st, &place);
    let mut parent = std::io::BufReader::new(fixtures::register_artifact_fixture(
        &mut st, "return", SECOND362,
    ));
    let mut store = profiles(&st).unwrap();
    assert_eq!(store.personal_address(binding).unwrap(), address);
    let check_freeze = |st: &mut DaemonState, id: &str, key: &str| {
        let agent = super::super::super::agent_tracking::directory(st)
            .unwrap()
            .into_iter()
            .find(|a| a.agent.agent_id == id)
            .unwrap();
        let result = crate::agent_tracking::set_guarded(
            st.store.connection(),
            "human",
            key,
            key.as_bytes(),
            &agent,
            true,
            Some(false),
            Some(0),
            true,
            now,
        )
        .unwrap();
        assert_eq!(result["outcome"], "role_protected");
        assert_eq!(result["changed"], false);
        assert!(!crate::agent_tracking::dormant(st.store.connection(), id).unwrap());
    };
    let freeze_key = Uuid::new_v4().to_string();
    check_freeze(&mut st, AGENT, &freeze_key);
    check_freeze(&mut st, SECOND362, &Uuid::new_v4().to_string());
    let status = json!({"version":1,"action":"request_status","request_id":"avant"});
    let seen = call(&mut st, status.clone()).unwrap();
    assert_eq!(seen["answer"]["state"], "answered");
    let summary: Value =
        serde_json::from_str(seen["answer"]["reply_summary"].as_str().unwrap()).unwrap();
    assert_eq!(
        summary,
        json!({"from":AGENT,"id":first_id,"summary":"Examen terminé","summary_truncated":false})
    );
    st.communication_projects.get_mut("conn-1").unwrap().2 = true;
    assert!(call(&mut st, ask("conflit")).is_err());
    st.communication_projects.get_mut("conn-1").unwrap().2 = false;
    let state = Arc::new(Mutex::new(st));
    let collect = |profile_address: &str| Op::CollectWake {
        address: profile_address.to_owned(),
        revision: address.revision,
        schedule: schedule.clone(),
    };
    scheduled_wakes_tick(&state, due, Instant::now());
    let wrong = DesktopAddressRequest {
        profile: original_profile.clone(),
        generation: 1,
        operation: collect(&original.address),
    };
    assert!(matches!(
        desktop_address::handle_with_clock("aux-role", &state, wrong, || due),
        DaemonToWrapper::Nack { .. }
    ));
    let restored = wake(&state, collect(&address.address), due);
    assert!(
        matches!(&restored,DaemonToWrapper::DesktopWakeResult{profile,status,label:Some(text),schedule:id,..}
        if profile==&profile_id && id==&schedule && status=="ready" && text=="Préparer le dossier"),
        "{restored:?}"
    );
    for at in [due + 1, due + 2] {
        let confirmation = wake(
            &state,
            Op::ConfirmWake {
                address: address.address.clone(),
                revision: address.revision,
                schedule: schedule.clone(),
            },
            at,
        );
        assert!(
            matches!(&confirmation,DaemonToWrapper::DesktopWakeResult{status,..}
            if status=="confirmed"),
            "{confirmation:?}"
        );
        scheduled_wakes_tick(&state, at, Instant::now());
    }
    let mut st = Arc::into_inner(state).unwrap().into_inner().unwrap();
    let saved = st.store.wake_schedule(&schedule).unwrap().unwrap();
    let limit = st.store.wake_limit(&saved, due + 2).unwrap().unwrap();
    assert_eq!((limit.prepared, limit.confirmed), (1, 1));
    assert!(saved.cancelled_at.is_some());
    let next = call(&mut st, ask("apres")).unwrap();
    assert_eq!(next["specialist_agent_id"], AGENT);
    let second_id = answer(&mut st, &mut child, "conn-1", AGENT, &next, "Examen apres");
    call(
        &mut st,
        json!({"version":1,"action":"clear_role_substitute","request_id":"withdraw",
        "project_id":project,"role_id":"recherche","expected_revision":1}),
    )
    .unwrap();
    // Le même reçu reste opposable même après retrait de la désignation.
    check_freeze(&mut st, AGENT, &freeze_key);
    let back = call(&mut st, ask("retour")).unwrap();
    assert_eq!(back["specialist_agent_id"], SECOND362);
    let third_id = answer(
        &mut st,
        &mut parent,
        "return",
        SECOND362,
        &back,
        "Examen retour",
    );
    for (request, id, sender) in [("apres", second_id, AGENT), ("retour", third_id, SECOND362)] {
        let answer = call(
            &mut st,
            json!({"version":1,"action":"request_status","request_id":request}),
        )
        .unwrap();
        assert_eq!(answer["answer"]["state"], "answered");
        let body: Value =
            serde_json::from_str(answer["answer"]["reply_summary"].as_str().unwrap()).unwrap();
        assert_eq!(
            body,
            json!({"from":sender,"id":id,"summary":"Examen terminé","summary_truncated":false})
        );
    }
    assert_eq!(call(&mut st, status).unwrap()["answer"], seen["answer"]);
    assert_eq!(
        serde_json::to_value(store.get_specialist(AGENT).unwrap().unwrap()).unwrap(),
        serde_json::to_value(before).unwrap()
    );
    assert_eq!(store.personal_address(original_binding).unwrap(), original);
    assert!(st.managed_by_instance.is_empty());
    assert!(store.set_personal_archive(binding, &address, true).is_ok());
    drop((child, parent, operator, store, st, root));
}
