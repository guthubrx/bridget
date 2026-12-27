use super::*;

fn choice(engine: &'static str, account: Option<&str>, remaining: Option<u8>) -> Choice {
    let (_, model, label) = SMALL_MODELS
        .iter()
        .find(|(known, ..)| *known == engine)
        .unwrap();
    Choice {
        target: ConnectionTarget {
            connection_id: format!("conn-{engine}"),
            machine_id: "ici".into(),
            engine: engine.into(),
            agent_type: engine.into(),
            enabled: true,
            display_name: None,
            managed: false,
            command: engine.into(),
            profile_dir: None,
            registry_path: String::new(),
            registry_host: String::new(),
            is_local: true,
        },
        engine,
        model: model.to_string(),
        label: label.to_string(),
        account: account.map(str::to_string),
        remaining,
        connected: true,
    }
}

#[test]
fn le_texte_ne_passe_jamais_par_les_arguments() {
    for (engine, model, _) in SMALL_MODELS {
        let args = arguments(engine, model);
        assert!(args.iter().any(|arg| arg == model), "{engine}");
        assert!(args.iter().all(|arg| arg.len() < 64), "{engine}");
    }
    // Les outils et réglages personnels restent hors de portée du modèle.
    assert!(arguments("codex", "m").contains(&"--ignore-user-config".into()));
    assert!(arguments("glm", "m").contains(&"--setting-sources".into()));
    let asked = prompt(Level::Short, "secret du projet", false);
    assert!(asked.contains("Omets les annonces"));
    let explicit = prompt(Level::Short, "réponse", true);
    assert!(explicit.contains("explicitement demandé") && !explicit.contains("Omets les annonces"));
    assert!(asked.contains("<texte>\nsecret du projet\n</texte>") && asked.contains("80 mots"));
}

#[test]
fn le_choix_garde_le_modele_puis_un_compte_qui_a_du_quota() {
    let all = [
        choice("codex", Some("a@x"), Some(0)),
        choice("codex", Some("b@x"), Some(96)),
        choice("claude", Some("a@x"), Some(6)),
        choice("glm", None, Some(99)),
    ];
    let ids = |wanted: &str| {
        attempts(&all, wanted)
            .iter()
            .map(Choice::id)
            .collect::<Vec<_>>()
    };
    // Automatique : jamais un compte vide, et un compte presque vide en dernier.
    let auto = [
        "codex/gpt-6-luna@b@x",
        "glm/glm-5.4",
        "claude/claude-haiku-5-5@a@x",
    ];
    assert_eq!(ids("auto"), auto);
    // Un grand modèle choisi passe d'abord, puis seulement des petits.
    let mut big = choice("claude", Some("a@x"), Some(50));
    big.model = "claude-opus-5-6".into();
    let mut other = big.clone();
    other.model = "claude-sonnet-5-6".into();
    let mixed = [other, big, all[1].clone(), all[3].clone()];
    let order = attempts(&mixed, "claude/claude-opus-5-6@a@x");
    let models: Vec<_> = order.iter().map(|choice| choice.model.as_str()).collect();
    assert_eq!(models, ["claude-opus-5-6", "gpt-6-luna", "glm-5.4"]);
    // Compte choisi vide : même modèle sur l'autre compte.
    assert_eq!(ids("codex/gpt-6-luna@a@x")[0], "codex/gpt-6-luna@b@x");
    // Un choix explicite passe même s'il reste peu.
    assert_eq!(
        ids("claude/claude-haiku-5-5@a@x")[0],
        "claude/claude-haiku-5-5@a@x"
    );
    // Réglage venu d'une autre machine : on retombe sur l'automatique.
    assert_eq!(ids("claude/inconnu@z"), auto);
    // Trois comptes qui refusent aussitôt ne privent pas du modèle suivant.
    let many = [
        choice("claude", Some("a@x"), Some(33)),
        choice("claude", Some("b@x"), Some(33)),
        choice("codex", None, None),
        choice("glm", None, Some(98)),
    ];
    assert!(
        attempts(&many, "auto")
            .iter()
            .any(|choice| choice.engine == "glm")
    );
    let mut offline = choice("codex", None, None);
    offline.connected = false;
    assert!(attempts(&[offline], "auto").is_empty());
}

#[test]
fn la_reponse_se_lit_sans_son_emballage() {
    let wrapped = r#"{"type":"result","is_error":false,"result":" Bonjour. "}"#;
    assert_eq!(spoken_text("claude", wrapped).as_deref(), Some("Bonjour."));
    assert_eq!(
        spoken_text("codex", "Bonjour.\n").as_deref(),
        Some("Bonjour.")
    );
    assert!(spoken_text("glm", r#"{"is_error":true,"result":"limite"}"#).is_none());
    assert!(spoken_text("codex", "  \n").is_none());
    assert_eq!(word_count("Oui : 3 lots - prêts."), 4);
}

#[test]
fn un_programme_muet_ou_en_echec_ne_bloque_pas() {
    let shell = |script: &str| {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script]);
        command
    };
    let started = Instant::now();
    let short = Duration::from_millis(400);
    assert!(call(shell("sleep 30 & sleep 30"), String::new(), short).is_none());
    assert!(started.elapsed() < Duration::from_secs(5));
    // Le programme annexe disparaît aussi, après un délai comme après un succès.
    let folder = ScratchDir::new().unwrap();
    let note = folder.0.join("annexe");
    let helper = format!(
        "(trap '' TERM; sleep 30) & echo $! > {}; echo ok",
        note.display()
    );
    let answer = call(shell(&helper), String::new(), Duration::from_secs(5));
    assert_eq!(answer.as_deref(), Some("ok\n"));
    let left: i32 = std::fs::read_to_string(&note)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    std::thread::sleep(Duration::from_millis(200));
    // SAFETY: le signal nul vérifie seulement l'existence du processus.
    assert_ne!(unsafe { libc::kill(left, 0) }, 0);
    let long = Duration::from_secs(5);
    assert_eq!(
        call(shell("cat"), "texte".into(), long).as_deref(),
        Some("texte")
    );
    assert!(call(shell("echo partiel; exit 3"), String::new(), long).is_none());
    // Programme qui ne lit pas son entrée : aucune attente, aucun arrêt brutal.
    let ignored = call(shell("echo fini"), "x".repeat(300_000), long);
    assert_eq!(ignored.as_deref(), Some("fini\n"));
}

#[test]
fn la_liste_commence_par_automatique() {
    let view = list(&[choice("codex", Some("a@x"), Some(96))]);
    assert_eq!(view["options"][0]["id"], "auto");
    assert_eq!(view["options"][0]["available"], true);
    assert_eq!(view["options"][1]["remaining_percent"], 96);
    assert_eq!(list(&[])["options"][0]["available"], false);
    assert!(execute(&["--level".into(), "long".into()]).is_err());
}

#[test]
fn une_prononciation_ne_contient_que_ce_que_la_voix_sait_lire() {
    let words = requested_words("FFmpeg\n\n worktree \nFFmpeg\ncommit\nnginx\nKubernetes").unwrap();
    assert_eq!(
        words,
        ["FFmpeg", "worktree", "commit", "nginx", "Kubernetes"]
    );
    let answer = "Voici :\n```json\n{\"FFmpeg\":\" èf èf èm pègue \",\"worktree\":\"ouorque tri\",\"commit\":\"Commit\",\"nginx\":\"ɛndʒɪn 3\",\"intrus\":\"non\"}\n```";
    let view = accepted_pronunciations(&words, answer).unwrap();
    // Alphabet phonétique et chiffre refusés, mot inconnu ignoré, mot oublié absent.
    assert_eq!(
        view["words"],
        json!({"FFmpeg": "èf èf èm pègue", "worktree": "ouorque tri", "commit": ""})
    );
    let long = format!("{{\"commit\":\"{}\"}}", "a".repeat(121));
    for refused in ["aucune idée", "{}", "}{", "{\"commit\":3}", &long] {
        assert!(
            accepted_pronunciations(&words, refused).is_none(),
            "{refused}"
        );
    }
    assert!(pronunciation_prompt(&words).contains("<mots>\nFFmpeg\nworktree\n"));
}

#[test]
fn la_liste_de_mots_est_bornee() {
    assert!(requested_words(" \n\n").is_err());
    assert!(requested_words(&"a".repeat(81)).is_err());
    assert!(requested_words("un\u{7}mot").is_err());
    let many = |count: usize| (0..count).map(|i| format!("mot{i}\n")).collect::<String>();
    assert_eq!(requested_words(&many(40)).unwrap().len(), 40);
    assert!(requested_words(&many(41)).is_err());
    let both = ["--pronounce", "--level", "court"].map(String::from);
    assert!(execute(&both).is_err());
}
