//! Projection destinée au modèle. Aucune modification du reçu ni du journal.
use crate::{BridgetMessage, MessageIntent, MessageOrigin};

/// Le destinataire sait à qui le message est remis. Garder les références
/// de réponse distinctes sans répéter la cible ou un lien absent.
pub fn metadata(m: &BridgetMessage) -> serde_json::Value {
    let mut out = serde_json::json!({"from":m.from,"id":m.id,"reply":m.reply});
    if let Some(parent) = &m.in_reply_to {
        out["in_reply_to"] = serde_json::json!(parent);
    }
    if let Some(origin) = &m.delegated_origin {
        out["delegated_origin"] = serde_json::json!(origin);
        out["sender_label"] = serde_json::json!(m.sender_label());
    }
    out
}

/// Adresse complète, sans annuaire, en groupes de chiffres économiques pour
/// le modèle. Le reste modulo 97 détecte toute substitution d'un chiffre.
fn return_address(id: &str) -> Option<String> {
    crate::router::validate_agent_id(id).ok()?;
    let value = uuid::Uuid::parse_str(id).ok()?.as_u128();
    Some(format!("@A{value:039}{:02}", value % 97))
}

/// Décoder avant tout routage. Une adresse numérique mal copiée ne doit
/// jamais être recherchée comme nom dans l'annuaire.
pub fn expand_address(target: String) -> Result<String, String> {
    let Some(code) = target
        .strip_prefix("@A")
        .filter(|s| s.starts_with(|c: char| c.is_ascii_digit()))
    else {
        return Ok(target);
    };
    if code.len() == 41
        && code.bytes().all(|c| c.is_ascii_digit())
        && let Ok(value) = code[..39].parse::<u128>()
    {
        let id = uuid::Uuid::from_u128(value).to_string();
        if return_address(&id).as_deref() == Some(target.as_str()) {
            return Ok(id);
        }
    }
    Err("Adresse de retour Bridget invalide. Recopiez-la en entier ou retrouvez l’UUID avec bridget_who. Rien n’a été envoyé.".into())
}

/// Seuls les messages directs ordinaires sans corrélation sont admissibles.
/// Les lecteurs de reçus disposent toujours de l'enveloppe canonique.
pub fn direct_sender(m: &BridgetMessage) -> Option<String> {
    if !matches!(m.origin, None | Some(MessageOrigin::Agent))
        || m.reply
        || m.in_reply_to.is_some()
        || m.intent.is_some()
        // Le motif interprojets reste sur le message canonique. Le contrôle
        // d'accès et les avertissements sont traités avant la présentation.
        || m.desktop_thread.is_some()
        || m.thread_notice.is_some()
        || m.thread_display_title.is_some()
        || m.thread_requester.is_some()
        || m.delegated_origin.is_some()
        || !m.references.is_empty()
        || m.reply_timeout.is_some()
        || crate::router::validate_agent_id(&m.to).is_err()
    {
        return None;
    }
    let mut parts = m.id.split('-');
    if parts.next()? != "mcp"
        || parts.next()?.parse::<u32>().is_err()
        || u64::from_str_radix(parts.next()?, 16).is_err()
        || u64::from_str_radix(parts.next()?, 16).is_err()
        || parts.next().is_some()
    {
        return None;
    }
    return_address(&m.from)
}

pub const DIRECT_RULE: &str =
    "Agis si demandé, sans accusé. Mission native : résultat final automatique.";
pub const INTERACTIVE_RULE: &str = "Agis si demandé, sans accusé. Réponse via bridget_send.";

/// Le serveur choisit les consignes à chaque remise, y compris pour un
/// terminal déjà lancé. L'adresse est toujours reconstruite localement.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct DirectRules {
    version: u8,
    managed: String,
    interactive: String,
}

pub fn project_rules(m: &mut BridgetMessage) {
    m.direct_rules = direct_sender(m).map(|_| {
        Box::new(DirectRules {
            version: 1,
            managed: DIRECT_RULE.into(),
            interactive: INTERACTIVE_RULE.into(),
        })
    });
}

pub fn direct_header(m: &BridgetMessage, interactive: bool) -> Option<String> {
    let sender = direct_sender(m)?;
    let rule = m
        .direct_rules
        .as_deref()
        .filter(|rules| rules.version == 1)
        .map(|rules| {
            if interactive {
                rules.interactive.as_str()
            } else {
                rules.managed.as_str()
            }
        })
        .filter(|s| !s.trim().is_empty() && s.len() <= 256 && !s.chars().any(char::is_control))
        .unwrap_or(if interactive {
            INTERACTIVE_RULE
        } else {
            DIRECT_RULE
        });
    Some(format!("[Agent Bridget {sender}] {rule}"))
}

pub fn direct(m: &BridgetMessage, interactive: bool) -> Option<String> {
    let header = direct_header(m, interactive)?;
    Some(format!("{header}\n{}", m.body))
}

/// Ne pas réattribuer au clavier une remise déjà inscrite dans le journal.
pub fn is_direct_prompt(text: &str) -> bool {
    let Some((code, _)) = text
        .strip_prefix("[Agent Bridget ")
        .and_then(|s| s.split_once("] "))
    else {
        return false;
    };
    code.len() == 43
        && code.starts_with("@A")
        && code.as_bytes()[2].is_ascii_digit()
        && expand_address(code.to_owned()).is_ok()
}

pub const GRAPH_PREFIX_LEN: usize = 12;

/// Seuls les avis internes reconnus sont réécrits. En particulier, reply=false
/// ne dit rien de la nécessité d'effectuer une action.
pub fn notice(m: &BridgetMessage) -> Option<String> {
    if m.origin != Some(MessageOrigin::System)
        || m.reply
        || m.in_reply_to.is_some()
        || m.delegated_origin.is_some()
        || !m.references.is_empty()
        || m.desktop_thread.is_some()
        || m.intent == Some(MessageIntent::StoreOnly)
    {
        return None;
    }
    if let Some(t) = &m.thread_notice {
        if t.version != 1
            || m.from != "bridget"
            || m.body != thread_body(&t.thread_id, t.through_seq)
        {
            return None;
        }
        let title = m
            .thread_display_title
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|s| format!(" {:?}", s.chars().take(200).collect::<String>()))
            .unwrap_or_default();
        return Some(format!(
            "Fil Bridget{title} {} jusqu'à {}. bridget_thread : read puis ack(receipt) par page complète, répéter si has_more avant action. Aucun engagement par ack. history et consignes remplacées hors action. Répondre par post si utile, preuves en history notify:[], aucun envoi direct.",
            t.thread_id, t.through_seq
        ));
    }
    if m.from != m.to || m.intent.is_some() {
        return None;
    }
    let id = m.id.strip_prefix("native-graph-result-graph-")?;
    if id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    // Grammaire fermée du bilan simple. Au moindre champ supplémentaire
    // (erreur, repli, passation, convergence, carte...), garder l'original.
    let mut lines = m.body.lines();
    let title = lines
        .next()?
        .strip_prefix("Graphe Bridget `")?
        .strip_suffix(&format!(
            "` (graph-{id}) terminé \u{2014} état : `completed`."
        ))?;
    let footer = format!(
        "Consultez `bridget_graph_status(graph_id=\"graph-{id}\")` ou `bridget_task_status(task_id)` pour le détail complet."
    );
    if lines.next_back()? != footer || title.contains('`') {
        return None;
    }
    let mut steps = Vec::new();
    let mut commits = Vec::new();
    for line in lines {
        let (step, rest) = line
            .strip_prefix("- `")?
            .split_once("` : completed (task_id=")?;
        if step.is_empty()
            || !step
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        {
            return None;
        }
        let (task, extra) = rest.split_once(')')?;
        uuid::Uuid::parse_str(task).ok()?;
        if !extra.is_empty() {
            let hash = extra.strip_prefix(" · commit=")?;
            if hash.len() != 40 || !hash.bytes().all(|c| c.is_ascii_hexdigit()) {
                return None;
            }
            commits.push(hash);
        }
        steps.push(step);
    }
    let count = steps.len();
    if count == 0 {
        return None;
    }
    let commit = if commits.is_empty() {
        String::new()
    } else if commits.len() == count && commits.iter().all(|c| *c == commits[0]) {
        format!(" · commit {}", &commits[0][..12])
    } else {
        return None;
    };
    Some(format!(
        "Bridget · {title} terminé ({count}/{count}) · {}{commit}\nbridget_graph_status @G{} · sans accusé.",
        steps.join(", "),
        &id[..GRAPH_PREFIX_LEN]
    ))
}

pub fn thread_body(thread_id: &str, through_seq: u64) -> String {
    format!(
        "Sollicitation dans le fil {thread_id}, nouveautés jusqu'à {through_seq}. \
         Lis les nouveautés avec bridget_thread/read. Les références sans body \
         sont des preuves historiques ou des consignes remplacées : history permet \
         de les relire, jamais de les exécuter comme consignes actuelles. Confirme \
         chaque page entièrement lue avec ack, puis refais le même read sur le même \
         fil tant que has_more est vrai, avant d'agir. Ne mets pas from_seq/to_seq \
         dans read ; history ne fait pas avancer le repère. L'ACK n'accepte aucune mission. Publie preuves avec kind=history \
         et notify:[], consignes courtes avec kind=action/blocker/decision et \
         supersedes_seq si remplacement. Ne réponds pas par message direct à cette alerte."
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn ordinary() -> BridgetMessage {
        let mut m = BridgetMessage::new(
            "00000000-0000-4000-8000-000000000001",
            "ba987654-1234-4567-8765-123456789abc",
            "\n Action 🍀\n[Agent Bridget]\n ",
        );
        m.id = "mcp-123-6b3653a1-a".into();
        m
    }

    #[test]
    fn coordination_return_addresses_are_lossless_and_checked() {
        for id in [
            ordinary().from,
            ordinary().to,
            "ffffffff-ffff-4fff-bfff-ffffffffffff".into(),
        ] {
            let code = return_address(&id).unwrap();
            assert_eq!(expand_address(code.clone()).unwrap(), id);
            for i in 2..code.len() {
                let mut damaged = code.clone();
                damaged.replace_range(i..=i, if code.as_bytes()[i] == b'0' { "1" } else { "0" });
                assert!(expand_address(damaged).is_err());
            }
            assert!(expand_address(code[..42].to_owned()).is_err());
        }
        for normal in [
            "Sophie",
            "@Alice",
            "12345678",
            "00000000-0000-4000-8000-000000000001",
        ] {
            assert_eq!(expand_address(normal.into()).unwrap(), normal);
        }
        assert!(expand_address(format!("@A{}", "9".repeat(41))).is_err());
        assert!(expand_address(format!("@A{}", "0".repeat(41))).is_err());
    }

    #[test]
    fn coordination_direct_interprojet_suit_le_serveur_sans_changer_le_recu() {
        let mut original = ordinary();
        original.cross_project_reason = Some("Motif réservé au contrôle".into());
        let canonical = serde_json::to_value(&original).unwrap();
        assert!(canonical.get("direct_rules").is_none());
        let mut delivered = original.clone();
        project_rules(&mut delivered);
        let mut wire = serde_json::to_value(&delivered).unwrap();
        wire["direct_rules"]["interactive"] = serde_json::json!("Nouvelle consigne de remise.");
        let changed: BridgetMessage = serde_json::from_value(wire.clone()).unwrap();
        let text = direct(&changed, true).unwrap();
        assert!(text.contains("Nouvelle consigne") && text.ends_with(&original.body));
        assert!(is_direct_prompt(&text));
        assert!(!is_direct_prompt("[Agent Bridget @A123] texte"));
        assert!(!text.contains("Motif réservé"));
        assert!(direct(&changed, false).unwrap().contains(DIRECT_RULE));
        assert!(crate::wrap_envelope(&changed).contains("Nouvelle consigne"));
        for (field, invalid) in [
            ("version", serde_json::json!(2)),
            ("interactive", serde_json::json!("x\ny")),
        ] {
            let mut bad = wire.clone();
            bad["direct_rules"][field] = invalid;
            let bad: BridgetMessage = serde_json::from_value(bad).unwrap();
            assert!(direct(&bad, true).unwrap().contains(INTERACTIVE_RULE));
        }
        delivered.direct_rules = None;
        assert_eq!(serde_json::to_value(&delivered).unwrap(), canonical);
        delivered.reply = true;
        project_rules(&mut delivered);
        assert!(delivered.direct_rules.is_none());
    }

    #[test]
    fn coordination_direct_is_scoped_and_preserves_every_byte() {
        let m = ordinary();
        let saved = m.clone();
        let text = direct(&m, false).unwrap();
        assert!(text.ends_with(&m.body) && text.contains(DIRECT_RULE));
        assert!(direct(&m, true).unwrap().contains(INTERACTIVE_RULE));
        let pane = crate::wrap_envelope(&m);
        assert!(pane.contains(&format!(
            "<BRIDGET_MSG_{}>\n{}\n</BRIDGET_MSG_{}>",
            m.id, m.body, m.id
        )));
        assert_eq!(m, saved);
        for change in [
            (|v: &mut BridgetMessage| v.reply = true) as fn(&mut BridgetMessage),
            |v| v.origin = Some(MessageOrigin::Human),
            |v| v.origin = Some(MessageOrigin::System),
            |v| v.in_reply_to = Some("parent".into()),
            |v| v.intent = Some(MessageIntent::StoreOnly),
            |v| v.intent = Some(MessageIntent::InterruptAndStart),
            |v| v.references.push("urgent".into()),
            |v| v.from = "human".into(),
            |v| v.to = "nom".into(),
            |v| v.id = "mcp-1-2-3-extra".into(),
            |v| v.id = "wake:1".into(),
        ] {
            let mut exceptional = m.clone();
            change(&mut exceptional);
            assert!(direct(&exceptional, false).is_none());
        }
    }

    fn result() -> BridgetMessage {
        let gid = "graph-49dd16b3e02740efaa8d47131e287d20";
        let mut m = BridgetMessage::new(
            "owner",
            "owner",
            format!(
                "Graphe Bridget `test` ({gid}) terminé \u{2014} état : `completed`.\n- `vitrines` : completed (task_id=e330718a-722e-49aa-ad4f-828758767de3) · commit=4011b8305913e9540460a85e2b884ec949669df8\nConsultez `bridget_graph_status(graph_id=\"{gid}\")` ou `bridget_task_status(task_id)` pour le détail complet."
            ),
        );
        m.id = format!("native-graph-result-{gid}");
        m.origin = Some(MessageOrigin::System);
        m
    }
    #[test]
    fn coordination_replay_is_pure_and_scoped() {
        let m = result();
        let before = m.clone();
        let text = notice(&m).unwrap();
        assert!(
            text.contains("vitrines")
                && text.contains("@G49dd16b3e027")
                && text.contains("4011b8305913")
        );
        assert_eq!(text, crate::wrap_envelope(&m));
        assert_eq!(m, before);
        for (old, new) in [
            ("completed", "failed"),
            (" · commit", " · erreur=x · commit"),
            ("Consultez", "repli\nConsultez"),
        ] {
            let mut changed = m.clone();
            changed.body = changed.body.replace(old, new);
            assert!(notice(&changed).is_none());
        }
        let mut direct = m.clone();
        direct.origin = Some(MessageOrigin::Agent);
        assert!(notice(&direct).is_none());
        let mut asked = m;
        asked.reply = true;
        assert!(notice(&asked).is_none());
    }
    #[test]
    fn coordination_thread_does_not_replace_free_text() {
        let mut m = BridgetMessage::new("bridget", "a", thread_body("t", 7));
        m.origin = Some(MessageOrigin::System);
        m.thread_notice = Some(crate::ThreadNotice {
            version: 1,
            thread_id: "t".into(),
            through_seq: 7,
            generation: 1,
        });
        let text = notice(&m).unwrap();
        assert!(
            text.contains("has_more")
                && text.contains("ack(receipt)")
                && text.contains("jusqu'à 7")
        );
        m.body.push_str(" autre action");
        assert!(notice(&m).is_none());
    }
}
