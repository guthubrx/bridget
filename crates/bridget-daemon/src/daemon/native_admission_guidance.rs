use super::*;

const PARENT_TIMEOUT: &str = "reply_timeout_exceeds_parent";

fn parent_timeout(code: &str) -> Value {
    // Seuls les trois nombres produits lors du contrôle sont publics.
    let mut parts = code.split(':').skip(1);
    let timing = (|| {
        let requested = parts.next()?.parse::<u64>().ok()?;
        let observed = parts.next()?.parse::<i64>().ok()?;
        let deadline = parts.next()?.parse::<i64>().ok()?;
        let remaining = deadline.saturating_sub(observed).max(0) as u64;
        (parts.next().is_none()
            && observed > 0
            && deadline > 0
            && (MISSION_REPLY_MIN_SECS..=MISSION_REPLY_MAX_SECS).contains(&requested)
            && requested > remaining)
            .then_some((requested, observed, deadline, remaining))
    })();
    let mut detail = json!({"field":"reply_timeout","scope":"this_request"});
    let (message, recovery) = if let Some((requested, observed, deadline, remaining)) = timing {
        detail["requested_secs"] = json!(requested);
        detail["observed_at"] = json!(observed);
        detail["parent_deadline_at"] = json!(deadline);
        detail["remaining_secs"] = json!(remaining);
        let action = if remaining < MISSION_REPLY_MIN_SECS {
            format!(
                "Le minimum de {MISSION_REPLY_MIN_SECS} s ne tient plus dans le temps disponible. Rendez le résultat au propriétaire avant l’échéance et attendez une nouvelle ronde autorisée."
            )
        } else {
            format!(
                "Revérifiez le temps restant avant toute nouvelle demande. Prévoyez une marge et au moins {MISSION_REPLY_MIN_SECS} s. Sinon, rendez le résultat au propriétaire avant l’échéance et attendez une nouvelle ronde autorisée."
            )
        };
        (
            format!(
                "Vous avez demandé {requested} s. Il restait {remaining} s à la mission parente au moment du contrôle."
            ),
            action,
        )
    } else {
        ("La durée demandée dépasse le temps restant de la mission parente.".to_string(),
         "L’échéance exacte manque. Faites vérifier la durée disponible avant toute nouvelle demande.".to_string())
    };
    detail["message"] = json!(format!(
        "{message} Seule cette demande est concernée. Les autres travaux autorisés peuvent continuer."
    ));
    detail["recovery"] = json!(format!(
        "Vérifiez le reçu sans renvoi. Si une tâche existe, suivez-la. {recovery}"
    ));
    json!({"status":"refused","code":PARENT_TIMEOUT,"message":detail["message"],"detail":detail})
}

pub(super) fn refusal(code: &str) -> Option<Value> {
    if code.split(':').next() == Some(PARENT_TIMEOUT) {
        return Some(parent_timeout(code));
    }
    if code == "task_limit" {
        // Plafonds réglables (console Bridget, onglet Quotas & cache) : citer les valeurs en vigueur.
        let (per_agent, fleet) = crate::instance_settings::mission_caps();
        let message = format!(
            "Plafond de missions atteint : vous avez déjà {per_agent} missions actives en même temps (plafond par agent), ou la flotte en compte {fleet} (plafond global). Bridget n'a pas lancé cette mission."
        );
        let recovery = format!(
            "Attendez qu'une de vos missions se termine, ou annulez avec bridget_task_cancel une mission devenue inutile, puis rejouez la même demande (même request_id). Dans un graphe, l'étape attend seule qu'une place se libère, sans action de votre part. Ce plafond ({per_agent} par agent, {fleet} pour la flotte) se règle dans la console Bridget, onglet Quotas & cache ; demandez à l'utilisateur s'il faut le relever."
        );
        return Some(json!({"status":"refused","code":code,
            "message":format!("{message} Ce refus concerne cette demande ; les autres travaux autorisés suivent leur propre état."),
            "detail":{"message":message,"recovery":recovery,"field":Value::Null,
            "human_action":"Si plus de missions simultanées sont nécessaires, demander à l'utilisateur de relever le plafond dans la console Bridget (onglet Quotas & cache)."}}));
    }
    if let Some(encoded) = code.strip_prefix("admission_cancelled:") {
        let workspace: Value = serde_json::from_str(encoded).ok()?;
        if !workspace["path"].is_string() || !workspace["branch"].is_string() {
            return None;
        }
        let mut view = refusal("admission_cancelled")?;
        view["detail"]["retained_workspace"] = workspace;
        return Some(view);
    }
    if let Some(detail) = code.strip_prefix("origin_request_invalid:") {
        let (field, cause) = detail.split_once(':').unwrap_or((detail, "unobserved"));
        let cause_text = match cause {
            "same_machine_target" => {
                "la cible désigne la machine source pour une stratégie dont ce relais ne prend pas en charge la préparation locale"
            }
            "invalid_envelope" => "la forme de l’enveloppe est invalide",
            "permissions_changed" => "le fait de permissions est invalide",
            "resource_limit" => "la taille admise est dépassée",
            "unobserved" => "la cause précise n’est pas conservée",
            _ => return None,
        };
        if !matches!(
            field,
            "worker"
                | "version"
                | "correlation_id"
                | "connection_epoch"
                | "expires_at_ms"
                | "envelope"
                | "parent"
                | "blocked"
                | "root"
                | "worktree"
                | "expected_thread"
                | "proof"
                | "target_machine"
                | "project_id"
                | "cwd"
                | "expected_base_commit"
                | "workspace"
        ) {
            return None;
        }
        let mut view = refusal("origin_request_invalid")?;
        view["detail"]["field"] = json!(field);
        view["detail"]["cause"] = json!(cause);
        if cause == "resource_limit" {
            view["detail"]["limit_bytes"] = match field {
                "envelope" => json!(128 * 1024),
                "workspace" => json!(4096),
                _ => Value::Null,
            };
        }
        view["detail"]["recovery"] = json!(format!(
            "Le validateur du relais d’origine a refusé le contrôle {field} : {cause_text}. Faire vérifier ce champ par le responsable Bridget dans la même demande et le même fait de session. Ce nom ne donne ni la valeur reçue ni un droit supplémentaire. Conserver la clé et l’enveloppe ; lire detail.admission avant toute reprise. Ne pas créer de remplacement d’issue inconnue. Les autres travaux autorisés suivent leur propre état."
        ));
        return Some(view);
    }
    let (message, recovery, field) = match code {
        "admission_cancelled" => (
            "Cette admission a été annulée par son propriétaire avant création de tâche.",
            "La clé conserve ce refus terminal : son rejeu ne crée aucune mission. Conserver les éventuels dossiers préparés ; si une création de worktree était déjà en cours, le journal du coordinateur conserve bridget_admission_workspace_retained avec la clé et le chemin laissé, sans annoncer un échec Git ni supprimer ce dossier. Une autre mission exige une nouvelle clé et son autorisation propre. Ce refus concerne cette admission ; les autres travaux autorisés suivent leur propre état.",
            None,
        ),
        "project_preparation_process_failed" => (
            "Conservez la clé et vérifiez le reçu de cette demande avant toute reprise.",
            "La commande SSH de préparation a échoué. Lisez detail.admission. Si une tâche existe, suivez son identifiant. Si l’admission est incertaine, vérifiez le reçu avec la même clé. Faites rapprocher les événements bridget_project_preparation du worker source et bridget_project_preparation_result du coordinateur par correlation_id et observed_at_unix. Sur la source, consultez le journal du service ou StandardErrorPath sous launchd pour lire l’opération inspect/prepare, exit_code et stderr_signature. En phase inspect, la première erreur peut concerner un autre lien. En phase prepare, la cible a déjà été identifiée. Vérifiez le dépôt et le commit en lecture seule, car un transfert a pu avoir lieu. Le code 255 seul ne prouve ni un refus de droits ni une panne réseau. Sans preuve, la cause reste inconnue. Ne recréez aucune mission pour tester. Les autres travaux autorisés peuvent continuer.",
            None,
        ),
        "project_preparation_transport_failed" => (
            "Faites vérifier le résultat du relais de préparation et le canal SSH configuré pour cette demande.",
            "Cet ancien code ne distingue pas un processus en échec d’une réponse hors borne et n’a pas conservé son opération ni son code de sortie. La cause reste inconnue. Conserver la clé, l’enveloppe et tout dépôt déjà préparé ; le responsable Bridget doit qualifier les faits disponibles sur le worker source et la cible, puis lire detail.admission avant une reprise. Ne déduire ni panne de réseau ni défaut de compte ou de droits. Ne pas recréer une mission d’issue inconnue. Les autres travaux autorisés suivent leur propre état.",
            None,
        ),
        "project_preparation_output_limit" => (
            "Faites vérifier la taille de la réponse de préparation, sans rejouer la mission.",
            "La réponse a dépassé la borne de lecture du relais de préparation. Ce refus ne prouve pas une panne SSH. Le responsable Bridget doit qualifier le format et la borne de réponse pour cette demande. Conserver la clé, l’enveloppe et tout dépôt déjà préparé ; lire detail.admission avant une reprise. Les autres travaux autorisés suivent leur propre état.",
            None,
        ),
        "project_preparation_git_required" => (
            "Utilisez le dossier existant sur sa machine source, ou faites vérifier une correspondance vers un dossier distant déjà présent.",
            "Le dossier source est hors Git et la destination inspectée n’existe pas. general/shared permet d’omettre expected_base_commit, mais ne copie pas automatiquement les fichiers hors Git vers une nouvelle machine. Pour rester sur la source, employer son machine_id déjà autorisé ; pour une autre machine, faire vérifier son dossier existant et sa correspondance native. Ne pas créer un dépôt Git ni transférer des documents pour contourner ce refus. Lire detail.admission avant de reprendre : une issue inconnue garde sa clé et son enveloppe ; un changement de machine nécessite une nouvelle demande identifiée après vérification qu’aucune tâche n’a été admise. Ce refus ne prouve pas un placement final ni une panne globale. Si le dossier distant requis n’est pas autorisé, demander cette seule décision à l’utilisateur.",
            Some("workspace"),
        ),
        "project_preparation_machine_mismatch" => (
            "Faire vérifier l'identité provisionnée de la machine cible dans les registres source, maître et worker.",
            "Ces identités diffèrent, ou l'une a changé pendant la préparation. Ce refus concerne le raccordement de cette demande. Un dépôt peut déjà être préparé sur la cible ; le conserver, sans l'effacer ni rejouer une mission. Le responsable Bridget doit comparer worker_id, révision et empreinte à l'autorité native actuelle. Aucun changement de compte ou de droits n'est déduit. Lire l'admission durable avant une reprise ; les autres travaux autorisés suivent leur propre état. Demander une décision humaine seulement si l'identité cible voulue reste ambiguë.",
            None,
        ),
        "project_preparation_additional_root_changed" => (
            "Faire vérifier l'autorisation de la racine additionnelle déjà utilisée par ce projet.",
            "La source, son propriétaire, son mode ou son accès diffère de l'autorisation connue, ou cette autorisation manque au maître. Une nouvelle destination privée seule ne change pas ce droit. Le responsable Bridget doit comparer ces champs dans les trois registres : machine source, maître et machine cible. Une source approuvée pour une autre machine active vaut aussi pour un projet neuf. Conserver les dépôts préparés, la clé et l'enveloppe. Ne pas ajouter un accès pour contourner le refus ; si un nouveau périmètre est réellement nécessaire, demander à l'utilisateur cette seule décision. Ce refus concerne cette admission ; les autres travaux autorisés suivent leur propre état.",
            None,
        ),
        "desktop_work_unconfirmed" => (
            "Actualisez le fil et son adresse dans le Bureau, puis vérifiez le reçu du départ.",
            "Le service ne peut plus confirmer le lien entre le profil et son projet pour cette mission. Les autres travaux gardent leurs propres réglages. Conservez la clé et le contenu avant toute nouvelle demande.",
            None,
        ),
        "work_limits_unavailable" => (
            "Vérifiez les limites de travail sur le poste de gestion, puis relisez le reçu avant toute nouvelle demande.",
            "Le service ne peut pas confirmer la durée applicable à ce départ. Les tâches déjà admises gardent leur durée et leurs résultats. Conservez la clé et le contenu si l’issue reste inconnue.",
            None,
        ),
        "reply_timeout_out_of_range" => (
            "Omettez reply_timeout pour travailler sans durée imposée, dans la limite du parent. Pour fixer une durée, indiquez au moins 60 secondes en nombre entier représentable exactement.",
            "reply_timeout borne la durée de la mission, pas l'attente de la réponse de cet outil. Ce refus concerne cette demande. Lire detail.admission : si un refus durable sans tâche est enregistré, corriger la durée dans une nouvelle demande identifiée ; un rejeu identique conserve ce refus. Une demande en cours ou d'issue inconnue garde sa clé et son enveloppe. Les autres travaux autorisés suivent leur propre état. Aucun changement de droits ni décision humaine n'est nécessaire pour corriger ce paramètre dans le périmètre déjà autorisé.",
            Some("reply_timeout"),
        ),
        "project_preparation_destination_occupied" => (
            "Faire vérifier le dossier destination et son identité Git (remote.origin.url) face à expected_git_identity du mapping de cette machine.",
            "Le chemin destination sur la machine cible est déjà occupé par un fichier, un dépôt ou un worktree dont l’identité Git ne correspond pas à expected_git_identity déclarée dans le registre. Le responsable Bridget doit comparer git config --local --get remote.origin.url dans ce dossier avec expected_git_identity sur le maître et le worker cible, puis corriger le mapping si l’identité déclarée est obsolète. Ne jamais écraser ni réinitialiser un dépôt existant. Conserver la clé et l’enveloppe ; lire detail.admission avant toute reprise. Les autres travaux autorisés suivent leur propre état.",
            Some("cwd"),
        ),
        "project_preparation_git_identity_mismatch" => (
            "Faire vérifier le rattachement Git du dossier source et de son worktree au mapping déclaré.",
            "Le dossier ou le worktree source ne partage pas le même répertoire Git commun (git-common-dir) que la racine du mapping retenu. Le responsable Bridget doit vérifier les chemins et les mappings déclarés sur la source et la cible, sans modifier le dépôt. Conserver la clé et lire detail.admission avant toute reprise.",
            Some("cwd"),
        ),
        "project_preparation_destination_missing" => (
            "Faire vérifier la présence du dossier destination déclaré pour ce projet sur la machine cible.",
            "Le chemin remote_root déclaré dans le mapping de cette machine n’existe pas ou n’est pas un dossier accessible. Le responsable Bridget doit vérifier le volume monté et le mapping sur la cible, sans créer de dossier arbitraire. Conserver la clé et lire detail.admission avant toute reprise.",
            Some("cwd"),
        ),
        "project_preparation_commit_missing" => (
            "Faire vérifier que le commit exact demandé est disponible et importé dans le dépôt cible.",
            "Après synchronisation, le SHA exact expected_base_commit reste introuvable dans le dépôt cible. Ne pas substituer HEAD ou une autre base. Le responsable Bridget doit vérifier la présence du commit sur la source et le transfert vers la cible, puis relire detail.admission avant toute reprise.",
            Some("expected_base_commit"),
        ),
        "project_preparation_git_remote_missing" => (
            "Corriger l’adresse remote.origin.url de ce dépôt Git local ou déclarer sa correspondance avant de relancer.",
            "L’adresse remote.origin.url de ce dépôt est vide, trop longue ou contient des caractères interdits, ou le dépôt n’en a pas et son chemin dépasse 256 octets. Corrigez l’adresse avec git remote set-url origin, ou ajoutez-en une avec git remote add origin. Conserver la clé et lire detail.admission avant toute reprise.",
            Some("cwd"),
        ),
        "project_preparation_mapping_changed" => (
            "Faire aligner la correspondance de ce projet entre les registres source, maître et worker cible.",
            "Le mapping du projet a changé ou diverge entre le registre source, le maître et le worker cible. Le responsable Bridget doit comparer leurs entrées sans déplacer de dossier actif. Conserver la clé et lire detail.admission avant toute reprise.",
            None,
        ),
        "project_preparation_checkout_incomplete" => (
            "Faire inspecter le worktree lié déjà présent sur la machine cible avant toute nouvelle préparation.",
            "Le worktree lié cible porte un reçu incomplet ou des fichiers suivis modifiés ou manquants. Conserver son contenu pour diagnostic ; ne pas le réinitialiser ni l’effacer à l’aveugle. Le responsable Bridget doit qualifier son état avant toute reprise.",
            Some("workspace"),
        ),
        "project_preparation_context_missing" => (
            "Faire charger la correction du raccordement de projet sur le worker source et le maître.",
            "La préparation a répondu sans transmettre de correspondance utilisable au maître. Ce refus concerne cette admission ; l'identité et le projet ne sont pas déclarés inconnus. Le responsable Bridget doit vérifier les images chargées et le retour du contexte natif de préparation. Conserver la clé et l'enveloppe ; lire l'admission durable avant une reprise, sans mission de remplacement. Les autres travaux autorisés suivent leur propre état. Si la maintenance nécessaire n'est pas autorisée, demander seulement l'accord pour charger cette correction.",
            None,
        ),
        "project_preparation_registry_missing" => (
            "Faire vérifier le fichier registre du worker cible et les liaisons SSH de fédération actives sur la machine source.",
            "L'inspection de préparation n'a trouvé aucun registre local lisible pour cette machine cible (ni via le processus worker actif, ni dans ~/.config/bridget/agents.json, ni dans le dossier distant de la liaison). Le responsable Bridget doit vérifier le chemin --registry-file du worker cible ainsi que les liaisons de fédération déclarées sur la machine source, sans modifier un autre projet. Conserver la clé et l'enveloppe ; lire detail.admission avant toute reprise. Ce refus concerne cette admission ; les autres travaux autorisés suivent leur propre état.",
            None,
        ),
        "project_preparation_registry_ambiguous" => (
            "Faire vérifier qu'un seul processus worker et un seul registre répondent pour cette machine cible.",
            "Plusieurs processus worker locaux correspondent à la même identité cible avec des fichiers registres différents. Le responsable Bridget doit arrêter le doublon et aligner l'unique registre autorisé sur la cible. Conserver la clé et lire detail.admission avant toute reprise.",
            None,
        ),
        "project_preparation_link_unavailable" => (
            "Faire vérifier qu'une unique liaison SSH de fédération active atteint bien la machine cible.",
            "Aucune liaison SSH de fédération n'a attesté cette machine cible, ou plusieurs liaisons distinctes ont revendiqué la même identité. Le responsable Bridget doit vérifier les liaisons dans ~/.local/share/bridget-federation sur la machine source (état, cible, absence de doublon). Conserver la clé et lire detail.admission avant toute reprise.",
            None,
        ),
        "project_preparation_ssh_inspect_timeout" | "project_preparation_ssh_prepare_timeout" => (
            "Faire vérifier la réactivité SSH et Git de la machine cible avant de relancer sous une nouvelle clé.",
            "La préparation du projet par SSH a dépassé son délai maximal lors de l'inspection ou du transfert vers la cible. Ce refus ne prouve pas une panne globale. Le responsable Bridget doit contrôler la liaison SSH et la charge disque/Git de la cible, puis relire detail.admission avant toute reprise.",
            None,
        ),
        "project_preparation_remote_failed" => (
            "Faire lire la sortie d'erreur du worker source à l'heure de ce refus pour qualifier l'échec distant.",
            "Le script distant de préparation a renvoyé un échec sans code plus spécifique. Le responsable Bridget doit vérifier le journal du worker source et l'état du dossier cible, sans supprimer un dépôt existant. Conserver la clé et lire detail.admission avant toute reprise.",
            None,
        ),
        "remote_placement_invalid" => (
            "Fournissez machine_id et project_id ensemble, ou omettez-les pour déléguer localement (ou utilisez bridget_auto_delegate).",
            "bridget_delegate exige machine_id et project_id ensemble pour un placement distant explicite ; fournir machine_id seul (sans project_id) ou un couple incohérent est refusé. Pour exécuter sur la machine courante, omettez machine_id et project_id, ou appelez bridget_auto_delegate (qui résout project_id automatiquement depuis cwd). Pour un placement distant explicite, reprenez machine_id et project_id depuis bridget_capabilities. Conserver la clé et lire detail.admission avant toute nouvelle demande.",
            Some("machine_id"),
        ),
        "remote_preparation_required" => (
            "Utilisez bridget_auto_delegate ou passez par le parcours de préparation distante avant bridget_delegate avec machine_id.",
            "Un placement distant explicite sur bridget_delegate requiert une préparation préalable du dossier projet sur la machine cible. Utilisez bridget_auto_delegate (qui orchestre la préparation et résout project_id) ou omettez machine_id pour un lancement local sur la machine courante. Conserver la clé et lire detail.admission avant toute reprise.",
            Some("machine_id"),
        ),
        "remote_fallback_forbidden" => (
            "Retirez le champ fallback pour un placement distant explicite, ou utilisez bridget_auto_delegate.",
            "Le champ fallback local de bridget_delegate n'est pas admis avec un placement distant explicite (machine_id). Utilisez bridget_auto_delegate pour bénéficier du routage flotte, ou retirez fallback avant de soumettre une nouvelle demande. Conserver la clé et lire detail.admission avant toute reprise.",
            Some("fallback"),
        ),
        "expected_base_commit_required" => (
            "Fournissez expected_base_commit : le SHA Git source complet manque.",
            "Dans cwd sur la machine du parent, lire le commit résolu : HEAD en shared, workspace.base_ref (HEAD si absent) en worktree. Donner le SHA complet de 40 caractères sans changer la version demandée. Le champ est requis dans un dépôt Git et pour compilation/worktree ; hors Git en general/shared seulement il peut être omis. Consulter detail.admission avant correction de l’enveloppe : une demande en cours ou d’issue inconnue ne doit pas être dupliquée ; un refus durable ne se rouvre pas au rejeu.",
            Some("expected_base_commit"),
        ),
        "cwd_outside_parent_project" => (
            "Utilisez un cwd inclus dans le dossier attesté du parent.",
            "Un worktree voisin ou la racine Git peuvent appartenir au même dépôt tout en restant hors du périmètre de ce parent. Conserver les droits actuels : travailler dans son dossier autorisé, ou demander à l’utilisateur d’ouvrir le travail depuis le parent approprié. Vérifier l’issue de l’ancienne demande avant tout changement de clé ou de paramètres.",
            Some("cwd"),
        ),
        "project_mapping_preference_invalid" => (
            "Faites vérifier le choix d’emplacement des prochaines missions sur cette machine.",
            "Plusieurs correspondances couvrent cette source et leur préférence est invalide ou cite une clé absente. Les tâches vivantes et les autres travaux autorisés suivent leur propre état. Demander au responsable de vérifier la section project_preferences et la présence du même mapping sur la source, le maître et le worker. Conserver les anciens mappings utilisés par les tâches vivantes. Ce refus ne déplace ni ne supprime leurs dossiers. Garder la clé et l’enveloppe ; lire detail.admission avant tout rejeu, attendre la fin de tous les appels et ne pas créer de remplacement d’issue inconnue.",
            None,
        ),
        "project_mapping_ambiguous" => (
            "Faites préciser l’emplacement prévu pour les prochaines missions sur cette machine.",
            "Plusieurs correspondances couvrent cette source. Le responsable doit qualifier le nouvel emplacement puis déclarer une préférence unique entre mappings de même source et mêmes droits additionnels. Un identifiant project_id explicite reste strict ; ne pas le changer dans une admission déjà enregistrée. Ne remplacer ni l’ancien mapping ni un dossier vivant. Garder la clé et lire detail.admission avant un rejeu ; les mêmes paramètres et l’absence d’appel concurrent restent requis.",
            None,
        ),
        "project_mapping_mismatch" => (
            "Faire vérifier la correspondance imposée pour cette demande.",
            "L’association demandée ne correspond pas à l’hôte ou au dossier source de ce parent. Conserver le projet, sa clé et son enveloppe ; comparer le mapping source, maître et worker avant toute correction autorisée. Ne pas modifier les droits ni déplacer un dossier actif. Lire detail.admission avant toute reprise ; une demande en cours ou d’issue inconnue ne doit pas être dupliquée.",
            Some("project_id"),
        ),
        "project_mapping_unknown" => (
            "Si vous avez renseigné project_id, vérifiez l’identifiant de la correspondance Bridget. L’identifiant Kairn se renseigne dans roadmap_ref.project_id pour lier la mission à un lot.",
            "Bridget n’a pas trouvé de correspondance applicable à ce contrôle. Si vous ne souhaitez pas imposer une correspondance, omettez project_id et conservez le cwd attesté du parent. Si le refus persiste, lisez detail.project_checks pour connaître l’étape et les machines concernées. Faites vérifier le dossier et l’hôte source dans les registres Bridget. La préparation se fait depuis l’hôte source déclaré ou sur la machine où tourne le parent. Gardez la clé et vérifiez detail.admission avant de corriger les paramètres. Ce diagnostic ne prouve pas une absence de correspondance sur tous les serveurs.",
            Some("project_id"),
        ),
        "remote_origin_host_mismatch" => (
            "Faites lancer cette mission par un agent de l’hôte source du projet (souvent le poste de l’utilisateur), ou gardez-la sur la machine où vous tournez.",
            "Règle de placement : une mission distante explicite (machine_id) n’est admise que depuis l’hôte source déclaré du projet, ou vers la machine même où tourne le parent. Un parent lancé sur un worker (par exemple dans un dépôt préparé sous bridget-projects) ne peut pas déléguer vers un autre worker. Deux voies : remettre la demande à l’agent propriétaire qui tourne sur l’hôte source, avec la liste exacte de ce qu’il faut faire ; ou déléguer sans machine_id, ou avec machine_id égal à votre machine, pour un travail qui peut s’y faire. Rien n’a été lancé. Ce refus ne prouve aucune panne de la machine cible ni de réseau. Ne pas copier de clés ni contourner par SSH. Une nouvelle demande corrigée prend une nouvelle request_id.",
            Some("machine_id"),
        ),
        "origin_request_invalid" => (
            "Transmettre ce refus au responsable Bridget pour vérifier la source et son attestation.",
            "L’enveloppe du relais d’origine n’a pas passé sa validation. Le champ divergent n’est pas attesté par ce reçu. Ce texte ne renseigne pas la version de la façade. Vérifier le cwd dans le périmètre du parent, la forme du SHA et les faits de session sans élargir les droits. Une réattestation seule ne prouve pas la résolution. Conserver la clé et vérifier son état durable ; ne pas créer de doublon.",
            None,
        ),
        "brief_invalid" => (
            "Validez le brief avec le prévol bridget_handoff action=preview.",
            "Lire le champ exact du refus de validation. objective et summary sont requis ; une référence kind=file exige label, host et path absolu. Une modification du brief change l’enveloppe. Si un reçu existe, conserver son canon et suivre son état ; ne pas modifier les paramètres d’un rejeu strict. Aucun ancien refus ne doit être relancé pour tester le format.",
            Some("brief"),
        ),
        "envelope_mismatch" => (
            "Reprenez les paramètres d’origine de cette clé pour retrouver son issue.",
            "Cette clé appartient déjà à une enveloppe différente. Changer le brief, le SHA, le cwd ou le workspace constitue une nouvelle demande. Une nouvelle clé est permise seulement après clarification de l’ancienne issue et absence de mission à doubler. Ne pas modifier le reçu ou recréer une tâche inconnue.",
            None,
        ),
        "graph_step_closed" => (
            "Consultez le graphe et les tentatives suivantes avant toute nouvelle demande.",
            "Le graphe a clos cette étape ou cet élément, ou remplacé sa tentative. Aucune mission ne démarrera sous cette clé. Conservez le reçu et vérifiez les tâches et résultats associés au même travail. Une nouvelle clé exige de confirmer que le travail reste nécessaire et sans doublon. Les autres éléments gardent leur propre état.",
            None,
        ),
        "task_unavailable" => (
            "Utilisez l’identifiant réel renvoyé par l’admission, depuis son parent propriétaire.",
            "Cette session ne peut pas lire cette tâche avec cet identifiant : le suivi natif (bridget_task_status) est réservé au parent propriétaire et ne s’applique pas à la session exécutante. Ce refus ne distingue pas une tâche absente d’une tâche hors de ses droits. La session exécutante reçoit son budget de ronde dans sa carte de mission et une pré-alerte avant échéance pour les rondes d’au moins 5 min. Après une interruption, le même nom d’agent ne suffit pas à prouver la reprise de la session propriétaire. Faites vérifier le rattachement de la session et son mandat avec le reçu d’origine, sans changer les droits. Ne demandez pas de résultat à un autre agent. Ne pas relancer une mission pour tester la lecture.",
            Some("task_id"),
        ),
        "agent_type_unknown" => (
            "Faire vérifier le profil de programme enregistré pour cette cible.",
            "Le type choisi n’existe pas dans le registre lu. Comparer le reçu, la machine et les profils déclarés avec le responsable Bridget ; ne pas inventer un type ou choisir un autre moteur pour contourner le refus.",
            None,
        ),
        "auto_admission_invalid" | "invalid_request" => (
            "Vérifier les champs de cette demande avec le schéma natif.",
            "Conserver l’enveloppe et le reçu. Comparer ses champs et leurs types au schéma de bridget_auto_delegate ; consulter detail.field et detail.cause s’ils sont fournis. Si le champ fautif n’est pas nommé, transmettre le reçu au mainteneur Bridget pour corriger ce diagnostic, sans multiplier les essais.",
            None,
        ),
        "child_requests_reviewer_unsupported" => (
            "Conserver child_requests=deny pour une revue indépendante.",
            "Le profil de revue choisi ne prend pas en charge le transfert des questions de l’enfant. Ne pas changer son rôle ou ses droits. Vérifier l’absence d’admission avant de corriger ce seul paramètre ; garder toute mission déjà connue.",
            Some("child_requests"),
        ),
        "cwd_unavailable" => (
            "Vérifier le dossier cwd sur la machine du parent.",
            "Le chemin source n’a pas pu être ouvert comme dossier. Vérifier son existence, sa lisibilité et sa forme absolue sur la machine appelante ; le dossier de destination ne le remplace pas. Conserver tous les fichiers et faire rétablir l’accès existant si nécessaire.",
            Some("cwd"),
        ),
        "delegations_halted" => (
            "Attendre la levée de l’arrêt des nouvelles délégations par son propriétaire humain.",
            "Lire l’état natif des contrôles. L’arrêt concerne les nouvelles admissions ; consulter et conserver les missions déjà admises. Un agent ne lève pas cet arrêt et ne le contourne pas avec une autre clé ou une autre machine.",
            None,
        ),
        "referent_paused" => (
            "Attendre la reprise décidée par le propriétaire humain.",
            "Lire le contrôle de pause et conserver cette demande. Ne pas lever une pause humaine ni fabriquer une nouvelle mission pour la contourner. Les lectures et les travaux hors de cette pause suivent leur propre état.",
            None,
        ),
        "effort_unavailable" | "model_unavailable" => (
            "Comparer le modèle et le niveau demandés au catalogue de cette connexion.",
            "Lire fleet.options pour la machine et le moteur imposés. Faire qualifier une observation manquante ; un modèle absent n’est pas une preuve de déconnexion du compte. Un choix humain explicite reste inchangé ; demander son choix si aucune option autorisée ne le satisfait.",
            Some("model/effort"),
        ),
        "expected_base_commit_outside_git" | "workspace_git_required" => (
            "Utiliser comme cwd le dépôt source contenant le commit demandé.",
            "La stratégie ou le SHA demandé exige Git, mais ce dossier n’a pas été reconnu comme dépôt source. Vérifier git rev-parse --show-toplevel dans cwd sur la machine du parent. Ne pas inventer un dépôt, changer le SHA ou déplacer un dossier pour passer le contrôle. Un travail réellement hors Git exige de confirmer ce besoin avant de corriger ses paramètres.",
            Some("cwd"),
        ),
        "resume_task_unavailable" => (
            "Vérifiez le task_id dans les missions du même propriétaire.",
            "La tâche est introuvable, inaccessible ou exclue de la reprise. Un lecteur neutre et une vue de commit ne partagent aucune conversation. Demandez au propriétaire de choisir sa propre mission ordinaire.",
            Some("resume_task_id"),
        ),
        "resume_task_active" => (
            "Relisez le statut de la mission encore ouverte et attendez la confirmation de son arrêt.",
            "La tâche ou une autre reprise de cette conversation reste active ou son arrêt est incertain. Conservez les clés. Utilisez bridget_task_continue uniquement si continuable est vrai et que cette suite est autorisée.",
            Some("resume_task_id"),
        ),
        "resume_capability_unavailable" => (
            "Conservez la tâche source et sa clé. Faites vérifier la capacité de reprise sur le poste d’origine.",
            "La préparation de cette reprise a été refusée avant le lancement. Bridget ne peut pas confirmer la capacité requise. Vérifiez le reçu et la preuve du programme installé avant tout nouvel essai. Les autres missions peuvent continuer.",
            Some("resume_task_id"),
        ),
        "resume_session_missing" => (
            "Vérifiez la disponibilité de la session sur la machine de la tâche close.",
            "La session du moteur est absente ou sa reprise ne peut être confirmée. Après vérification du reçu et de l'arrêt, créez une mission ordinaire en joignant le résumé dont vous disposez à sa consigne.",
            Some("resume_task_id"),
        ),
        "resume_workspace_missing" => (
            "Retrouvez le dossier et la stratégie de la tâche close sur sa machine.",
            "Vérifiez le cwd et la stratégie de la mission close. Bridget recrée un worktree retiré si sa branche existe encore. Si la branche est perdue, demandez à l'utilisateur quelle nouvelle mission autoriser.",
            Some("workspace"),
        ),
        "resume_route_unavailable" => (
            "Vérifiez la machine, le compte, le moteur et le modèle de la tâche close.",
            "La route initiale ne peut être confirmée. Vérifiez le catalogue et la capacité de reprise sur cette machine. Conservez les clés et demandez à l'utilisateur de rétablir la connexion si elle est indisponible.",
            Some("resume_task_id"),
        ),
        "keep_alive_out_of_range" => (
            "Donner keep_alive_secs entre 60 et 7200 secondes (2 h au plus), ou omettre ce champ.",
            "Ce paramètre borne la disponibilité conservée de l’enfant ; il ne règle ni l’attente d’un appel ni la durée de sa mission. Corriger le champ seulement après lecture du sort de l’admission ; ne pas remplacer une tâche connue ou d’issue inconnue.",
            Some("keep_alive_secs"),
        ),
        "keep_alive_not_enabled" => (
            "Lancer une nouvelle mission distincte : la garde keep_alive n’était pas activée sur cette tâche.",
            "bridget_task_continue exige keep_alive_secs dès l’admission initiale. Lire bridget_task_status pour récupérer le résultat, le commit ou le dossier de travail conservé (detail.execution.execution_cwd) avant d’ouvrir une nouvelle mission avec une nouvelle request_id.",
            Some("task_id"),
        ),
        "keep_alive_ended" => (
            "Relire bridget_task_status et inspecter le dossier de travail conservé avant une nouvelle mission.",
            "Cette tâche ne peut plus recevoir de nouvelle ronde par bridget_task_continue : elle a été annulée, a échoué, ou sa fenêtre keep_alive est expirée (voir detail.task_state et detail.cancellation_source). Ses fichiers, modifications non commitées et commits éventuels restent conservés dans le dossier indiqué par detail.execution.execution_cwd. Sauvegardez ou vérifiez ce dossier avant d’ouvrir une nouvelle mission avec une nouvelle request_id.",
            Some("task_id"),
        ),
        "round_in_progress" => (
            "Attendre la fin de la ronde en cours avant d’appeler bridget_task_continue.",
            "Une ronde est encore active sur cette tâche. Suivez son avancement avec bridget_task_status ou bridget_task_wait ; pour transmettre une précision pendant son exécution, utilisez bridget_send (intent=steer ou queue) plutôt que d’annuler la tâche.",
            Some("task_id"),
        ),
        "result_delivery_pending" => (
            "Relire bridget_task_status dans quelques instants avant de relancer bridget_task_continue.",
            "Le résultat de la ronde précédente est enregistré mais sa remise au parent est encore en cours. Attendez sa réception puis réessayez bridget_task_continue.",
            Some("task_id"),
        ),
        "remote_task_changed" => (
            "Relire bridget_task_status : l’état ou le placement de cette tâche distante a changé pendant la vérification.",
            "La tâche distante a changé d’état (ex. annulée, terminée ou garde libérée) pendant le contrôle distant. Lisez bridget_task_status et detail.execution pour vérifier son état réel et le chemin du worktree conservé avant toute décision ; ne dupliquez pas la mission sans vérification.",
            Some("task_id"),
        ),
        "provider_quota_exhausted" => (
            "Lire la fenêtre de quota et le retour annoncés pour le compte choisi.",
            "Conserver la mission et son reçu. Attendre le retour attesté si une heure est connue ; sinon faire préciser cette observation. Ne pas transposer le quota d’un autre compte, changer la connexion ou lancer une mission de remplacement sans choix autorisé.",
            None,
        ),
        "parent_execution_ambiguous" => (
            "Faire solder par le mainteneur Bridget les exécutions de cet agent restées bloquées au démarrage.",
            "Bridget a trouvé plus d'une exécution en cours pour l'agent parent et ne sait pas à laquelle rattacher la mission. C'est en général une exécution restée en démarrage sans jamais recevoir de tour, que l'entretien solde après 6 heures sans mise à jour. Ce refus ne vient ni du changement de modèle ni des paramètres de la demande. Conserver request_id ; rejouer à l'identique une fois l'exécution soldée. Ne pas créer de remplacement.",
            None,
        ),
        "retention_saturated" => (
            "Le plafond global de rétention SQLite du démon maître (4 096 tâches et reçus conservés, tous projets et machines confondus) est saturé.",
            "Ce plafond est global sur le démon maître et sans lien avec les dossiers de travail (worktrees) sur disque ; bridget_task_ack ne libère pas la rétention. Conservez request_id et signalez cet incident au mainteneur Bridget pour purger les conservations soldées, puis rejouez à l'identique après déblocage. Ne supprimez aucun dossier de travail ni reçu manuellement.",
            None,
        ),
        "task_limit" => (
            "Le plafond de missions actives simultanées est atteint (128 sur la flotte ou 16 pour cet agent parent).",
            "Attendez la fin d'une mission en cours ou annulez une mission active devenue inutile via bridget_task_cancel avant de relancer. Conservez request_id pour rejouer proprement une fois une place libérée.",
            None,
        ),
        "workspace_path_unsafe" => (
            "Faire vérifier le chemin de travail demandé et son identité physique.",
            "Comparer le chemin absolu, ses liens, son propriétaire et les racines protégées avec le placement approuvé. Conserver le dossier existant ; ne pas le remplacer ou modifier ses permissions pour passer le contrôle. Toute nouvelle destination doit être confirmée si elle dépasse le mandat.",
            Some("workspace"),
        ),
        "workspace_repo_unsupported" => (
            "Faire qualifier les options Git particulières du dépôt source.",
            "Le dépôt utilise une forme que la préparation n’a pas confirmée : filtre, inclusion, clone partiel ou worktreeConfig selon le détail reçu. Transmettre ce détail et le SHA au mainteneur Bridget. Ne pas réécrire la configuration Git, recopier le projet ou changer de stratégie sans vérifier les travaux conservés.",
            Some("workspace"),
        ),
        "neutral_context_options_invalid" => (
            "Pour context=neutral, donner posture=discovery et retirer workspace, brief, child_requests=forward, fallback et service_tier.",
            "Un lecteur neutre reçoit seulement le texte de la mission. Il n’a aucun outil, aucun fichier et aucune consigne. Mettre dans task tout ce qu’il doit lire. Si la mission exige des fichiers, omettre context : le lecteur n’est alors plus neutre.",
            Some("context"),
        ),
        "neutral_context_requires_claude" => (
            "Pour context=neutral, choisir engine=claude ou omettre engine.",
            "Bridget ne garantit l’absence de consignes et de mémoire que pour Claude. Aucun autre moteur n’est substitué : le résultat passerait à tort pour neutre.",
            Some("engine"),
        ),
        "neutral_context_unavailable_on_machine" => (
            "Choisir une machine dont le worker est à jour, ou omettre machine_id.",
            "Le worker de cette machine n’annonce pas encore le lancement neutre. Rien n’a été lancé. Si toutes les machines sont refusées, transmettre ce code au mainteneur Bridget. Ne pas retirer context en présentant le résultat comme neutre.",
            Some("machine_id"),
        ),
        "workspace_requires_development" => (
            "Faire confirmer la posture nécessaire à ce dossier de travail.",
            "La stratégie demandée ne correspond pas à la posture effective admise. Une revue en lecture conserve discovery ; un développement exige l’autorisation déjà accordée au parent. Ne pas augmenter les droits d’un enfant pour contourner le refus. Vérifier les paramètres puis demander seulement la décision manquante si nécessaire.",
            Some("posture"),
        ),
        _ => return None,
    };
    Some(json!({"status":"refused","code":code,
        "message":format!("{message} Ce refus concerne cette demande ; les autres travaux autorisés suivent leur propre état."),
        "detail":{"message":message,"recovery":recovery,"field":field,
        "human_action":"Si la résolution dépasse vos droits, demander à l’utilisateur une décision ciblée sur le dossier, le placement ou l’accès aux faits manquants décrits ci-dessus. Ne pas demander un arrêt global ou une augmentation de droits pour contourner le refus."}}))
}

fn is_project_context_code(code: &str) -> bool {
    matches!(
        code,
        "project_mapping_unknown"
            | "project_mapping_mismatch"
            | "project_mapping_ambiguous"
            | "project_mapping_preference_invalid"
            | "project_preparation_git_required"
    )
}

/// Diagnostic borné. Les autres familles gardent leur code historique.
pub(super) fn mapping_context_error(stage: &str, refused: &BTreeMap<String, String>) -> String {
    // Une autre famille garde son code et son guidage propres, quel que soit
    // l'ordre des machines. Le contexte de correspondance reste partiel.
    if let Some(code) = refused.values().find(|code| !is_project_context_code(code)) {
        return code.clone();
    }
    let code = refused
        .values()
        .next()
        .map(String::as_str)
        .unwrap_or("project_mapping_unknown");
    let checks = refused
        .iter()
        .map(|(machine, reason)| {
            json!({
                "machine_id": machine,
                "code": if is_project_context_code(reason) {reason.as_str()} else {"unobserved"},
            })
        })
        .collect::<Vec<_>>();
    format!(
        "routing_project_refused:{}",
        json!({"stage": stage,"code": code,"checks": checks})
    )
}

pub(super) fn contextual_refusal(encoded: &str) -> Value {
    let fallback = || {
        let mut view = refusal("project_mapping_unknown").expect("known refusal");
        view["detail"]["context_status"] = json!("unavailable");
        view
    };
    if encoded.len() > 8192 {
        return fallback();
    }
    let Ok(value) = serde_json::from_str::<Value>(encoded) else {
        return fallback();
    };
    let Some(object) = value.as_object().filter(|v| v.len() == 3) else {
        return fallback();
    };
    let Some(stage) = object
        .get("stage")
        .and_then(Value::as_str)
        .filter(|v| matches!(*v, "project_preparation" | "candidate_mapping"))
    else {
        return fallback();
    };
    let Some(code) = object
        .get("code")
        .and_then(Value::as_str)
        .filter(|v| is_project_context_code(v))
    else {
        return fallback();
    };
    let Some(checks) = object
        .get("checks")
        .and_then(Value::as_array)
        .filter(|v| !v.is_empty() && v.len() <= 16)
    else {
        return fallback();
    };
    let mut previous: Option<&str> = None;
    for check in checks {
        if check.as_object().is_none_or(|v| v.len() != 2) {
            return fallback();
        }
        let Some(machine) = check["machine_id"].as_str().filter(|v| {
            v.len() <= 256
                && bridget_core::host_is_attested(v)
                && v.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
        }) else {
            return fallback();
        };
        if previous.is_some_and(|v| v >= machine) {
            return fallback();
        }
        previous = Some(machine);
        if !check["code"]
            .as_str()
            .is_some_and(|v| is_project_context_code(v) || v == "unobserved")
        {
            return fallback();
        }
    }
    if checks[0]["code"] != code {
        return fallback();
    }
    let mut result = refusal(code).expect("known refusal");
    if matches!(code, "project_mapping_unknown" | "project_mapping_mismatch")
        && checks.iter().all(|check| check["code"] == code)
    {
        // Le résumé des étapes ne transmet pas toujours le détail de reprise.
        let cause = if code == "project_mapping_unknown" {
            "Vérifiez project_id si vous l’avez imposé, sinon vérifiez le dossier et son origine."
        } else {
            "La correspondance imposée ne couvre pas l’origine ou le dossier du parent."
        };
        result["message"] = json!(format!(
            "{cause} Sur la machine du parent, vérifiez le dossier autorisé. Pour une autre cible, vérifiez la source déclarée du projet. Un commit commun ne suffit pas. roadmap_ref.project_id relie le lot Kairn. Vérifiez le reçu et les tâches avant toute reprise, sans doubler une étape incertaine. Ce refus concerne cette demande. Les autres travaux autorisés peuvent continuer selon leur état."
        ));
    } else if !matches!(
        code,
        "project_mapping_unknown" | "project_preparation_git_required"
    ) {
        result["message"] = json!(
            "Faire vérifier les correspondances indiquées dans detail.project_checks, sur les machines et à l’étape nommées. Ce refus concerne cette demande, sans prouver un choix final de machine ni une panne globale. Les autres travaux autorisés suivent leur propre état."
        );
    }
    result["detail"]["stage"] = json!(stage);
    result["detail"]["scope"] = json!("this_admission");
    result["detail"]["context_status"] = json!("observed");
    result["detail"]["execution_selection"] = json!("not_attested_by_this_diagnostic");
    result["detail"]["coverage"] = json!(if checks
        .iter()
        .any(|c| c["code"] == "project_preparation_git_required")
    {
        "known_project_preparation_refusals"
    } else {
        "mapping_refusals_only"
    });
    result["detail"]["project_checks"] = json!(checks);
    result["detail"]["verification"] = json!(
        "Les codes fermés de correspondance et de préparation hors Git sont conservés par machine. unobserved signifie que la cause précise de cet autre refus n’est pas publiée ici. Ce diagnostic ne prouve pas l’absence de correspondance sur tous les serveurs."
    );
    result
}

#[cfg(test)]
mod tests {
    #[test]
    fn spec271_preparation_guidance_distinguishes_new_facts_from_legacy_unknown() {
        let view = refusal("project_preparation_process_failed").unwrap();
        assert_eq!(view["code"], "project_preparation_process_failed");
        assert!(
            view["detail"]["recovery"]
                .as_str()
                .unwrap()
                .contains("bridget_project_preparation")
        );
        let recovery = view["detail"]["recovery"].as_str().unwrap();
        for clue in [
            "stderr_signature",
            "autre lien",
            "cible a déjà été identifiée",
            "lecture seule",
        ] {
            assert!(recovery.contains(clue));
        }
        assert!(view["detail"].get("transport").is_none());
        let legacy = refusal("project_preparation_transport_failed").unwrap();
        assert!(
            legacy["detail"]["recovery"]
                .as_str()
                .unwrap()
                .contains("inconnue")
        );
        assert!(refusal("project_preparation_output_limit").is_some());
    }

    #[test]
    fn spec331_project_preparation_destination_occupied_has_actionable_guidance() {
        let view = refusal("project_preparation_destination_occupied").unwrap();
        assert_eq!(view["code"], "project_preparation_destination_occupied");
        let recovery = view["detail"]["recovery"].as_str().unwrap();
        assert!(recovery.contains("expected_git_identity"));
        assert!(recovery.contains("remote.origin.url"));
        for code in [
            "project_preparation_git_identity_mismatch",
            "project_preparation_destination_missing",
            "project_preparation_commit_missing",
            "project_preparation_mapping_changed",
            "project_preparation_checkout_incomplete",
            "project_preparation_registry_missing",
            "project_preparation_registry_ambiguous",
            "project_preparation_link_unavailable",
            "project_preparation_ssh_inspect_timeout",
            "project_preparation_ssh_prepare_timeout",
            "project_preparation_remote_failed",
        ] {
            let v = refusal(code).unwrap_or_else(|| panic!("guidage manquant pour {code}"));
            assert_eq!(v["code"], code);
            assert!(!v.to_string().contains("sans fournir de diagnostic"));
        }
    }

    use super::*;
    #[test]
    fn spec252_non_git_refusal_keeps_machine_and_useful_action() {
        let causes = BTreeMap::from([
            ("cartae".into(), "project_preparation_git_required".into()),
            ("sysle2".into(), "project_mapping_unknown".into()),
        ]);
        let encoded = mapping_context_error("project_preparation", &causes);
        let view = contextual_refusal(encoded.strip_prefix("routing_project_refused:").unwrap());
        assert_eq!(view["code"], "project_preparation_git_required");
        assert_eq!(view["detail"]["project_checks"][0]["machine_id"], "cartae");
        assert_eq!(view["detail"]["stage"], "project_preparation");
        assert!(
            view["detail"]["recovery"]
                .as_str()
                .unwrap()
                .contains("ne copie pas automatiquement")
        );
        assert!(!view.to_string().contains("sans fournir de diagnostic"));
        // Un refus de lien/droits reste distinct, même dans un lot hors Git.
        assert_eq!(
            mapping_context_error(
                "project_preparation",
                &BTreeMap::from([
                    ("cartae".into(), "origin_proof_busy".into()),
                    ("sysle2".into(), "project_preparation_git_required".into()),
                ])
            ),
            "origin_proof_busy"
        );
        assert!(view.to_string().len() < 8192);
    }
    #[test]
    fn incdbeb6042_graph_summary_keeps_source_and_receipt_guidance() {
        for code in ["project_mapping_unknown", "project_mapping_mismatch"] {
            let error = mapping_context_error(
                "candidate_mapping",
                &BTreeMap::from([("worker".into(), code.into())]),
            );
            let view = contextual_refusal(error.strip_prefix("routing_project_refused:").unwrap());
            let message = view["message"].as_str().unwrap();
            assert!(message.contains("machine du parent"), "{message}");
            assert!(message.contains("source déclarée"), "{message}");
            assert!(message.contains("reçu"), "{message}");
            assert!(message.contains("roadmap_ref.project_id"), "{message}");
            assert_eq!(view["detail"]["project_checks"][0]["code"], code);
            assert_eq!(view["detail"]["scope"], "this_admission");
        }
    }

    #[test]
    fn spec221_project_context_keeps_machine_stage_code_and_closed_bounds() {
        for code in [
            "project_mapping_unknown",
            "project_mapping_mismatch",
            "project_mapping_ambiguous",
            "project_mapping_preference_invalid",
        ] {
            let error = mapping_context_error(
                "candidate_mapping",
                &BTreeMap::from([("cartae".into(), code.into())]),
            );
            let view = contextual_refusal(error.strip_prefix("routing_project_refused:").unwrap());
            assert_eq!(view["code"], code);
            assert_eq!(view["detail"]["context_status"], "observed");
            if code == "project_mapping_unknown" {
                assert!(
                    view["message"]
                        .as_str()
                        .unwrap()
                        .contains("roadmap_ref.project_id")
                );
                assert!(
                    view["detail"]["recovery"]
                        .as_str()
                        .unwrap()
                        .contains("omettez project_id")
                );
                assert_eq!(view["detail"]["project_checks"][0]["machine_id"], "cartae");
            }
        }
        for (first, second) in [
            ("project_mapping_unknown", "origin_proof_busy"),
            ("project_preparation_timeout", "project_mapping_mismatch"),
            ("project_mapping_unknown", "project_preparation_busy"),
        ] {
            let refused = BTreeMap::from([
                ("cartae".into(), first.into()),
                ("sysle2".into(), second.into()),
            ]);
            let expected = if is_project_context_code(first) {
                second
            } else {
                first
            };
            assert_eq!(
                mapping_context_error("project_preparation", &refused),
                expected
            );
        }
        let causes = BTreeMap::from([
            ("cartae".into(), "project_mapping_unknown".into()),
            ("sysle2".into(), "project_mapping_mismatch".into()),
        ]);
        let error = mapping_context_error("project_preparation", &causes);
        let view = contextual_refusal(error.strip_prefix("routing_project_refused:").unwrap());
        assert_eq!(view["code"], "project_mapping_unknown");
        assert_eq!(view["detail"]["stage"], "project_preparation");
        assert_eq!(view["detail"]["project_checks"][0]["machine_id"], "cartae");
        assert_eq!(
            view["detail"]["project_checks"][1]["code"],
            "project_mapping_mismatch"
        );
        assert!(!view.to_string().contains("PRIVATE"));
        assert_eq!(
            view["detail"]["execution_selection"],
            "not_attested_by_this_diagnostic"
        );
        assert!(view.to_string().len() < 8192);
        assert_eq!(
            mapping_context_error(
                "project_preparation",
                &BTreeMap::from([("cartae".into(), "permission_attestation_unavailable".into())])
            ),
            "permission_attestation_unavailable"
        );
        for raw in [
            "PRIVATE",
            r#"{"stage":"project_preparation","code":"PRIVATE","checks":[]}"#,
            r#"{"stage":"chosen","code":"project_mapping_unknown","checks":[{"machine_id":"cartae","code":"project_mapping_unknown"}]}"#,
        ] {
            let rejected = contextual_refusal(raw);
            assert_eq!(rejected["detail"]["context_status"], "unavailable");
            assert!(!rejected.to_string().contains("PRIVATE"));
        }
        let mut invalid =
            serde_json::from_str::<Value>(error.strip_prefix("routing_project_refused:").unwrap())
                .unwrap();
        invalid["checks"][0]["machine_id"] = json!("/private/path");
        assert_eq!(
            contextual_refusal(&invalid.to_string())["detail"]["context_status"],
            "unavailable"
        );
        invalid["checks"]=json!((0..17).map(|i|json!({"machine_id":format!("host-{i:02}"),"code":"project_mapping_unknown"})).collect::<Vec<_>>());
        assert_eq!(
            contextual_refusal(&invalid.to_string())["detail"]["context_status"],
            "unavailable"
        );
    }

    #[test]
    fn spec236_origin_validation_field_is_closed_and_not_a_version_claim() {
        let plain = refusal("origin_request_invalid").unwrap();
        assert!(plain["detail"]["field"].is_null());
        assert!(!plain.to_string().contains("ancien code"));
        for field in [
            "worker",
            "version",
            "correlation_id",
            "connection_epoch",
            "expires_at_ms",
            "envelope",
            "parent",
            "blocked",
            "root",
            "worktree",
            "expected_thread",
            "proof",
            "target_machine",
            "project_id",
            "cwd",
            "expected_base_commit",
            "workspace",
        ] {
            let view = refusal(&format!("origin_request_invalid:{field}")).unwrap();
            assert_eq!(view["code"], "origin_request_invalid");
            assert_eq!(view["detail"]["field"], field);
            assert!(view["detail"]["recovery"].as_str().unwrap().contains(field));
        }
        for (field, limit) in [("envelope", 128 * 1024), ("workspace", 4096)] {
            let view = refusal(&format!("origin_request_invalid:{field}:resource_limit")).unwrap();
            assert_eq!(view["detail"]["cause"], "resource_limit");
            assert_eq!(view["detail"]["limit_bytes"], limit);
        }
        let same = refusal("origin_request_invalid:target_machine:same_machine_target").unwrap();
        assert_eq!(same["detail"]["field"], "target_machine");
        assert_eq!(same["detail"]["cause"], "same_machine_target");
        assert!(
            same["detail"]["recovery"]
                .as_str()
                .unwrap()
                .contains("cible désigne la machine source")
        );
        let view = refusal("origin_request_invalid:parent:permissions_changed").unwrap();
        assert_eq!(view["detail"]["cause"], "permissions_changed");
        for field in ["secret/path", "cwd:PRIVATE", "", "parent\nPRIVATE"] {
            assert!(refusal(&format!("origin_request_invalid:{field}")).is_none());
        }
    }

    #[test]
    fn spec211_refusals_name_action_scope_and_human_decision() {
        for code in [
            "remote_placement_invalid",
            "remote_preparation_required",
            "remote_fallback_forbidden",
            "expected_base_commit_required",
            "cwd_outside_parent_project",
            "project_mapping_unknown",
            "remote_origin_host_mismatch",
            "project_mapping_mismatch",
            "project_mapping_preference_invalid",
            "project_mapping_ambiguous",
            "origin_request_invalid",
            "brief_invalid",
            "envelope_mismatch",
            "task_unavailable",
        ] {
            let r = refusal(code).unwrap();
            assert_eq!(r["code"], code);
            assert!(r["message"].as_str().unwrap().contains("cette demande"));
            assert!(r["message"].as_str().unwrap().contains("autres travaux"));
            assert!(r["detail"]["recovery"].as_str().unwrap().len() > 120);
            assert!(
                r["detail"]["human_action"]
                    .as_str()
                    .unwrap()
                    .contains("utilisateur")
            );
        }
        let unavailable_recovery = refusal("task_unavailable").unwrap()["detail"]["recovery"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(unavailable_recovery.contains("ne distingue pas"));
        assert!(unavailable_recovery.contains("session exécutante"));
        assert!(unavailable_recovery.contains("budget de ronde"));
        assert!(unavailable_recovery.contains("sans changer les droits"));
        assert!(
            refusal("origin_request_invalid").unwrap()["detail"]["recovery"]
                .as_str()
                .unwrap()
                .contains("n’est pas attesté")
        );
        assert!(refusal("unknown:private").is_none());
    }
}

/// Guidage fermé et exhaustif du protocole worker ; un nouveau refus doit
/// recevoir son action ici avant de compiler. Aucun texte distant n'est repris.
pub(super) fn worker_action(reason: bridget_transport::protocol::WorkerRefusal) -> &'static str {
    use bridget_transport::protocol::WorkerRefusal::*;
    match reason {
        ResumeSessionMissing => {
            "Vérifiez la session du moteur sur cet hôte. Si elle est perdue, après confirmation de l'arrêt, créez une mission ordinaire avec un résumé dans la consigne."
        }
        ResumeWorkspaceMissing => {
            "Vérifiez que le dossier de la tâche close existe toujours sur cet hôte et que le worktree est resté sur sa branche."
        }
        UnsupportedVersion | CapabilityRequired => {
            "Faites charger une version Bridget compatible sur les deux composants de cette machine ; conservez la tâche et son reçu."
        }
        InvalidEnvelope => {
            "Faites vérifier le champ invalide du reçu par le mainteneur Bridget, sans changer la clé ni les droits."
        }
        Unauthorized | PermissionsChanged => {
            "Vérifiez la session propriétaire et les droits déjà accordés ; une extension de droits exige une décision humaine ciblée."
        }
        StaleConnection | WorkerUnavailable | ProbeExpired => {
            "Vérifiez le retour du lien natif de cette machine, puis relisez la même tâche ; ne créez pas de remplacement d'issue inconnue."
        }
        PlacementMismatch | CommandMismatch | DefinitionChanged => {
            "Faites comparer le placement, la commande et la définition enregistrés avec le reçu de cette tâche ; conservez ses fichiers."
        }
        PrepareExpired | ReleaseExpired | ResultSlotExpired => {
            "Relisez l'échéance et l'arrêt natif de cette tâche avant toute nouvelle admission autorisée ; le rejeu ne redémarre pas une tâche close."
        }
        ResourceLimit => {
            "Faites lire l'occupation du budget nommé sur cette machine ; conservez les travaux actifs et demandez une décision humaine seulement si la capacité autorisée doit changer."
        }
        StoreUnavailable => {
            "Faites vérifier le journal et l'accès au magasin natif de cette machine ; ne supprimez ni reçu ni tâche pour le rouvrir."
        }
        DiskFull => {
            "Faites vérifier l'espace libre sur le volume de cette tâche et retirez seulement les copies dont les usages et la clôture sont établis."
        }
        FilesystemAccessDenied => {
            "Faites vérifier le propriétaire et le mode du dossier visé ; un accès nouveau exige une décision humaine, pas un contournement."
        }
        WorkspacePrepareFailed | WorkspacePrepareIncomplete => {
            "Faites lire la cause et l'étape de préparation dans ce reçu, puis vérifiez le dossier conservé avant toute reprise."
        }
        JournalUnavailable => {
            "Conservez la tâche et faites vérifier son journal sur le worker ; un journal indisponible ne prouve pas l'arrêt du travail."
        }
        ResultConflict => {
            "Conservez les deux références de résultat et faites comparer leurs empreintes ; aucun résultat ne doit être écrasé."
        }
        UnknownExecution => {
            "Relisez l'identifiant d'exécution de la tâche auprès de son propriétaire ; ne démarrez pas une nouvelle exécution pour retrouver l'ancienne."
        }
    }
}

pub(super) fn worker_start_action(error: &str) -> Option<&'static str> {
    let error = error.strip_prefix("remote_start_failed:").unwrap_or(error);
    let reason = error
        .strip_prefix("remote_prepare:")
        .or_else(|| error.strip_prefix("remote_workspace_prepare:"))?;
    let mut snake = String::new();
    for (i, c) in reason.chars().enumerate() {
        if !c.is_ascii_alphabetic() {
            return None;
        }
        if i > 0 && c.is_ascii_uppercase() {
            snake.push('_');
        }
        snake.push(c.to_ascii_lowercase());
    }
    serde_json::from_value::<bridget_transport::protocol::WorkerRefusal>(json!(snake))
        .ok()
        .map(worker_action)
}

#[cfg(test)]
mod exhaustive244_tests {
    use super::*;
    use std::collections::BTreeSet;
    #[test]
    fn spec244_refus_terminaux_admission_sans_repli_opaque() {
        let source = include_str!("native_delegation.rs");
        let function = source
            .split("fn auto_terminal_refusal_code(")
            .nth(1)
            .unwrap()
            .split("fn close_auto_admission_error(")
            .next()
            .unwrap();
        let codes = function
            .split('"')
            .skip(1)
            .step_by(2)
            .filter(|s| s.contains('_'))
            .map(|s| s.split(':').next().unwrap())
            .collect::<BTreeSet<_>>();
        let missing = codes
            .iter()
            .filter(|code| {
                let r = failure(code);
                r["message"]
                    .as_str()
                    .is_none_or(|m| m.contains("sans fournir de diagnostic"))
                    || r["detail"]["recovery"]
                        .as_str()
                        .is_none_or(|m| m.len() < 40)
            })
            .copied()
            .collect::<Vec<_>>();
        assert!(
            missing.is_empty(),
            "guidages d’admission absents : {missing:?}"
        );
    }
    #[test]
    fn spec244_chaque_refus_worker_a_une_action() {
        let source = include_str!("../../../bridget-transport/src/protocol.rs");
        let body = source
            .split("pub enum WorkerRefusal {")
            .nth(1)
            .unwrap()
            .split('}')
            .next()
            .unwrap();
        for line in body.lines().map(str::trim).filter(|s| !s.is_empty()) {
            let variant = line
                .strip_suffix(',')
                .expect("énumération worker unitaire fermée");
            let error = format!("remote_start_failed:remote_prepare:{variant}");
            let action = worker_start_action(&error)
                .unwrap_or_else(|| panic!("guidage manquant : {variant}"));
            assert!(action.len() > 40, "action absente : {variant}");
        }
        assert!(worker_start_action("remote_prepare:texte libre secret").is_none());
    }
}
