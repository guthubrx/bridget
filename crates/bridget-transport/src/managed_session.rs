//! Frontière commune des sessions d'équipiers gérés.
//!
//! Elle reste volontairement plus étroite que les protocoles fournisseurs :
//! le wrapper ne consomme que la livraison, les événements, le journal et le
//! cycle de vie. Les adaptateurs conservent leurs détails propres derrière
//! cette frontière.

use crate::journal::{JournalLiveFeed, JournalWriter};
use crate::protocol::{
    ChildProviderRequest, ChildRequestAnswer, PresenceMode, ProviderObservation, ProviderOperation,
};
use crate::transport::{Transport, TransportError};
use bridget_core::BridgetMessage;
use std::path::Path;

/// Échéance monotone de la négociation synchrone sur le fil de lancement.
/// Les lecteurs et le traitement des tours ne l'héritent pas.
#[derive(Clone)]
pub struct StartupBudget {
    deadline: std::time::Instant,
    cancelled: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
}
thread_local! {
    static STARTUP: std::cell::RefCell<Option<StartupBudget>> = const { std::cell::RefCell::new(None) };
}
impl StartupBudget {
    pub fn new(
        remaining: std::time::Duration,
        cancelled: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
    ) -> Self {
        Self {
            deadline: std::time::Instant::now() + remaining.min(std::time::Duration::from_secs(20)),
            cancelled,
        }
    }
    pub fn run<R>(&self, start: impl FnOnce() -> R) -> R {
        struct Reset(Option<StartupBudget>);
        impl Drop for Reset {
            fn drop(&mut self) {
                STARTUP.set(self.0.take());
            }
        }
        let _guard = Reset(STARTUP.replace(Some(self.clone())));
        start()
    }
    pub fn remaining(&self) -> std::time::Duration {
        if self
            .cancelled
            .as_ref()
            .is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Acquire))
        {
            return std::time::Duration::ZERO;
        }
        self.deadline
            .saturating_duration_since(std::time::Instant::now())
    }
    pub(crate) fn active() -> bool {
        STARTUP.with_borrow(Option::is_some)
    }
    pub(crate) fn check() -> Result<(), TransportError> {
        if STARTUP.with_borrow(|scope| {
            scope
                .as_ref()
                .is_some_and(|budget| budget.remaining().is_zero())
        }) {
            return Err(TransportError::DeliveryFailed(
                "resume_session_missing".into(),
            ));
        }
        Ok(())
    }
    pub(crate) fn cleanup() -> std::time::Duration {
        use std::time::Duration;
        STARTUP.with_borrow(|scope| {
            scope.as_ref().map_or(Duration::from_secs(4), |budget| {
                budget
                    .deadline
                    .saturating_duration_since(std::time::Instant::now())
                    .clamp(Duration::from_millis(500), Duration::from_secs(2))
            })
        })
    }
    pub(crate) fn recv<T>(
        rx: &std::sync::mpsc::Receiver<T>,
        timeout: std::time::Duration,
    ) -> Result<T, std::sync::mpsc::RecvTimeoutError> {
        use std::{
            sync::mpsc::RecvTimeoutError,
            time::{Duration, Instant},
        };
        let Some(budget) = STARTUP.with_borrow(Clone::clone) else {
            return rx.recv_timeout(timeout);
        };
        let start = Instant::now();
        loop {
            let remaining = budget
                .remaining()
                .min(timeout.saturating_sub(start.elapsed()));
            if remaining.is_zero() {
                return Err(RecvTimeoutError::Timeout);
            }
            match rx.recv_timeout(remaining.min(Duration::from_millis(50))) {
                Err(RecvTimeoutError::Timeout) => continue,
                result => return result,
            }
        }
    }
}

/// Arrêt borné d'un enfant DÉTENU depuis son lancement. Le groupe n'est
/// utilisable que si l'appelant l'a créé avec process_group(0). Aucun SIGKILL,
/// aucun succès inventé : un survivant reste identifié dans l'erreur.
pub fn stop_owned_child(
    child: &mut std::process::Child,
    process_group: bool,
    budget: std::time::Duration,
) -> std::io::Result<()> {
    stop_sequence(child, process_group, budget, &[libc::SIGTERM, libc::SIGINT])
}

/// Les adaptateurs isolés (y compris par setsid après exec) possèdent
/// leur groupe. Dans le groupe du wrapper, seul le PID enfant est visé.
/// Après récolte, seul le groupe de même identifiant peut encore subsister.
pub(crate) fn adapter_owns_group(child: &std::process::Child) -> bool {
    let pid = child.id() as libc::pid_t;
    // SAFETY: lecture du groupe du PID détenu, sans envoi de signal.
    let group = unsafe { libc::getpgid(pid) };
    group == pid
        || (group < 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH))
}

/// Arrêt définitif de l'adaptateur en respectant le groupe du superviseur.
/// L'escalade est exclue de la preuve d'arrêt préalable au repli.
pub(crate) fn terminate_adapter(child: &mut std::process::Child) -> std::io::Result<()> {
    // En réconciliation ordinaire le wrapper dispose de 500 ms avant
    // le signal forcé. Escalader après 300 ms et réserver le reste à wait.
    stop_sequence(
        child,
        adapter_owns_group(child),
        std::time::Duration::from_millis(450),
        &[libc::SIGTERM, libc::SIGINT, libc::SIGKILL],
    )
}

/// Même après la disparition du groupe, un descripteur hérité par un
/// processus extérieur ne doit pas immobiliser le wrapper.
pub(crate) fn finish_thread(handle: std::thread::JoinHandle<()>) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(300);
    while !handle.is_finished() {
        if std::time::Instant::now() >= deadline {
            log::warn!("Fil de transport toujours occupé après arrêt, détaché");
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let _ = handle.join();
}

fn stop_sequence(
    child: &mut std::process::Child,
    process_group: bool,
    budget: std::time::Duration,
    signals: &[i32],
) -> std::io::Result<()> {
    let pid = child.id() as i32;
    let target = if process_group { -pid } else { pid };
    let started = std::time::Instant::now();
    for (index, signal) in signals.iter().copied().enumerate() {
        let exited = child.try_wait()?.is_some();
        if exited
            && (!process_group
                // SAFETY: kill(pid, 0) est l'idiome POSIX de sonde d'existence ; aucun signal n'est envoyé.
                || unsafe { libc::kill(target, 0) } < 0
                    && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH))
        {
            return Ok(());
        }
        // SAFETY: kill ne déréférence aucun pointeur ; ses arguments sont des entiers.
        if unsafe { libc::kill(target, signal) } < 0 {
            let error = std::io::Error::last_os_error();
            // macOS répond EPERM pour un groupe dont le chef vient de finir sans être
            // encore récolté. Rien n'est conclu ici : la boucle constate la disparition,
            // sinon le signal suivant part et l'échec final reste annoncé.
            if !matches!(error.raw_os_error(), Some(libc::ESRCH | libc::EPERM)) {
                return Err(error);
            }
        }
        let deadline = started + budget.mul_f64((index + 1) as f64 / signals.len() as f64);
        while std::time::Instant::now() < deadline {
            let exited = child.try_wait()?.is_some();
            if exited
                && (!process_group
                    // SAFETY: kill(pid, 0) est l'idiome POSIX de sonde d'existence ; aucun signal n'est envoyé.
                    || unsafe { libc::kill(target, 0) } < 0
                        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH))
            {
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::TimedOut,
        format!("arrêt non confirmé du processus/groupe détenu {pid} après signaux {signals:?}"),
    ))
}

/// Source attestée d'un événement de session.
///
/// La v1 ne contient que la source déjà réellement consommée par Bridget.
/// Les futurs pilotes n'ajoutent une variante qu'au moment où ils émettent un
/// événement public : ne pas anticiper leur vocabulaire ici.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ManagedEventSource {
    Acp,
    ClaudeStreamJson,
    CodexAppServer,
}

/// Provenance des octets portés par un événement.
///
/// Une ligne effectivement lue sur stdout ne doit jamais être confondue avec
/// un fait interne produit par le wrapper (annulation locale, échec du
/// journal, etc.). Les adaptateurs gardent ainsi la frontière d'observation
/// honnête, y compris pour une notification fournisseur inconnue.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ManagedEventOrigin {
    SourceLine,
    Internal,
}

/// Identité de présence attestée par le pilote de session.
///
/// Le wrapper ne déduit jamais ce descripteur du protocole qu'il implémente :
/// il le transporte aussi bien au premier Register qu'à chaque reconnexion.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManagedSessionDescriptor {
    pub transport: String,
    pub mode: PresenceMode,
    pub location: Option<String>,
}

/// Identité et corrélations réellement observées par une session fournisseur.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManagedProviderIdentity {
    pub provider_kind: String,
    pub provider_session_id: Option<String>,
    pub provider_thread_id: Option<String>,
    pub active_turn_id: Option<String>,
    pub provider_item_id: Option<String>,
    pub capabilities_revision: Option<String>,
    /// Baseline attestée du binaire, absente tant qu'aucune sonde versionnée
    /// ne l'a réellement fournie à la session.
    pub provider_observation: Option<ProviderObservation>,
}

/// Attente explicite d une décision externe, distincte d un tour actif.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManagedWaitState {
    Approval { request_id: String },
    UserInput { request_id: String },
}
/// Projection neutre des événements que le wrapper consomme aujourd'hui.
///
/// Chaque événement conserve les octets émis par son pilote à cette frontière
/// de session. Le wrapper ne traite donc jamais une variante ACP directement
/// et un adaptateur futur peut préserver ses bytes sans les réduire à une
/// chaîne de diagnostic.
#[derive(Debug, Clone)]
pub struct ManagedEvent {
    pub source: ManagedEventSource,
    pub origin: ManagedEventOrigin,
    pub raw: Vec<u8>,
    pub kind: ManagedEventKind,
}

impl ManagedEvent {
    pub fn source_line(source: ManagedEventSource, raw: Vec<u8>, kind: ManagedEventKind) -> Self {
        Self {
            source,
            origin: ManagedEventOrigin::SourceLine,
            raw,
            kind,
        }
    }

    pub fn internal(source: ManagedEventSource, raw: Vec<u8>, kind: ManagedEventKind) -> Self {
        Self {
            source,
            origin: ManagedEventOrigin::Internal,
            raw,
            kind,
        }
    }
}

#[derive(Debug, Clone)]
pub enum ManagedEventKind {
    /// Demande normalisée du callback fournisseur, sans décision locale.
    ProviderRequest {
        request: ChildProviderRequest,
    },
    /// Activité attestée sans message Bridget (tour humain natif).
    ActivityObserved {
        in_progress: bool,
    },
    TurnStarted {
        message_id: String,
    },
    PromptDispatched {
        message_id: String,
    },
    TurnFinished {
        message: BridgetMessage,
        response: String,
        terminal: ManagedTerminal,
    },
    DeliveryRejected {
        message_id: String,
        reason: String,
    },
    /// Modèle et effort effectivement retournés par le pilote. L'effort
    /// absent reste une absence attestée, jamais un réglage par défaut local.
    RuntimeObserved {
        model: String,
        effort: Option<String>,
    },
    /// Limite fournisseur effectivement annoncée par le pilote. Le wrapper la
    /// transmet telle quelle au daemon ; il n'en tire aucune décision locale.
    RateLimitObserved {
        window: String,
        status: String,
        resets_at: Option<i64>,
        /// Pourcentage consommé si le fournisseur l'atteste ; sinon absent.
        used_percent: Option<u8>,
        credits: Option<crate::protocol::CodexCredits>,
    },
    /// Modèle réellement annoncé par le flux natif. L'absence de cet événement
    /// n'autorise aucun verdict : un flux muet reste sans écart.
    ModelObserved {
        model: String,
    },
    /// Consommation d'un tour effectivement lue du flux natif. Les compteurs
    /// absents ou incomplets ne deviennent jamais un zéro inventé : le pilote
    /// n'émet cet événement que lorsque le schéma attesté est entier.
    UsageObserved {
        input_tokens: u64,
        output_tokens: u64,
        cache_creation_input_tokens: u64,
        cache_read_input_tokens: u64,
    },
    /// Corrélations attestées sans faire dériver un état local par le wrapper.
    ProviderContextObserved {
        identity: ManagedProviderIdentity,
    },
    /// Attente explicite d autorisation ou de saisie, corrélée au fournisseur.
    Waiting {
        state: ManagedWaitState,
    },
    Update {
        detail: String,
    },
    /// Incident récupérable projeté par un adaptateur. Il ne transporte ni
    /// corps fournisseur ni argument d'outil: seuls un code stable et une
    /// référence pseudonymisée franchissent la frontière commune.
    Diagnostic {
        code: String,
        reference: String,
    },
    Error {
        detail: String,
    },
    JournalFailed {
        detail: String,
    },
}

/// Issue terminale normalisée par l'adaptateur au bord fournisseur.
///
/// La couche commune ne connaît ni `stopReason` ACP ni une chaîne native
/// particulière. Le détail d'un refus reste attesté, mais sa sémantique est
/// fermée avant d'atteindre le wrapper.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManagedTerminal {
    Completed,
    Cancelled,
    Failed { detail: String },
}

/// Issue fermée d'une demande de continuité. `Reconstructed` est un repli
/// déclaré: il ne signifie jamais que le fil fournisseur a été repris.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManagedContinuation {
    Native {
        provider_thread_id: String,
    },
    Forked {
        provider_thread_id: String,
        parent_thread_id: String,
    },
    Reconstructed {
        reason: String,
    },
    Refused {
        reason: String,
    },
}

fn continuation_fallback(
    observation: Option<ProviderObservation>,
    operation: ProviderOperation,
) -> ManagedContinuation {
    if observation.is_none_or(|observation| !observation.supports(operation)) {
        return ManagedContinuation::Reconstructed {
            reason: match operation {
                ProviderOperation::Resume => "resume_not_attested".to_string(),
                ProviderOperation::Fork => "fork_not_attested".to_string(),
                _ => "continuation_not_attested".to_string(),
            },
        };
    }
    ManagedContinuation::Refused {
        reason: "continuation_not_implemented".to_string(),
    }
}

/// Le demandeur peut lui-même être un agent géré. Masquer ses arguments
/// privés avant de tronquer un détail d'outil, y compris si un adaptateur
/// encapsule les paramètres dans une chaîne ou un objet intermédiaire.
pub(crate) fn journal_tool_input(input: &serde_json::Value) -> String {
    let serialized = input.to_string();
    if serialized.contains("resume_fallback_context") {
        return "[arguments privés]".into();
    }
    serialized
}

/// Contexte privé, appliqué après journalisation. Seule la consigne de la
/// mission désignée consomme le repli, même si une autre livraison la précède.
#[derive(Default)]
pub(crate) struct PrivateInstructions {
    pub profile: Option<String>,
    pub fallback: Option<(String, String)>,
}

impl PrivateInstructions {
    pub fn for_message(&mut self, id: &str) -> Option<String> {
        if self
            .fallback
            .as_ref()
            .is_some_and(|(mission, _)| mission == id)
        {
            let (_, context) = self.fallback.take()?;
            return Some(match &self.profile {
                Some(profile) => format!("{profile}\n\n{context}"),
                None => context,
            });
        }
        self.profile.clone()
    }
}

/// Certains moteurs n'identifient la session chargée qu'au premier tour.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ResumeConfirmation {
    Pending,
    Confirmed,
    Rejected,
}

/// Contrat commun d'une session enfant gérée.
///
/// `Transport` porte la livraison et l'état de vie ; ce trait ajoute
/// exclusivement les opérations de session dont le wrapper a besoin. Il ne
/// déclare ni modèle, ni quota, ni sémantique de protocole fournisseur.
pub trait ManagedSession: Transport {
    /// Mise au repos et arrêt prouvés avant changement de dossier.
    /// Aucun adaptateur ne peut remplacer une conversation par défaut.
    /// Un échec interdit tout second lancement ; l'appelant conserve la session.
    fn stop_for_workspace_repair(
        &mut self,
        _budget: std::time::Duration,
    ) -> Result<ManagedProviderIdentity, TransportError> {
        Err(TransportError::DeliveryFailed(
            "workspace_repair_unsupported".into(),
        ))
    }

    /// O(1) par défaut : aucun ancien pilote n'accorde une demande différée.
    fn answer_provider_request(
        &mut self,
        _answer: &ChildRequestAnswer,
    ) -> Result<(), TransportError> {
        Err(TransportError::DeliveryFailed(
            "child_requests_unsupported".into(),
        ))
    }
    /// Politique réellement annoncée par le fournisseur, et sa session.
    /// Aucune valeur de repli ne donne de droits si le pilote ne l'observe pas.
    fn provider_permissions(&self) -> Option<(String, serde_json::Value, u64, Option<String>)> {
        None
    }
    /// Lecture de la session existante, sans création de fil ni inférence.
    fn runtime_catalogue(&mut self) -> crate::protocol::RuntimeCatalogueOutcome {
        crate::protocol::RuntimeCatalogueOutcome::Refused {
            reason: crate::protocol::RuntimeSelectionRefusal::Unsupported,
        }
    }
    /// Choix explicite de session, sans tour caché. Le défaut refuse : aucun
    /// adaptateur ne simule une commande de modèle par un prompt.
    fn select_runtime(
        &mut self,
        _selection: crate::protocol::RuntimeSelection,
    ) -> crate::protocol::RuntimeSelectionOutcome {
        crate::protocol::RuntimeSelectionOutcome::Refused {
            reason: crate::protocol::RuntimeSelectionRefusal::Unsupported,
        }
    }
    /// Consigne individuelle conservée uniquement par le pilote en mémoire.
    ///
    /// Elle ne devient jamais un `BridgetMessage`: les implémentations qui la
    /// prennent en charge l'ajoutent à la prochaine vraie demande fournisseur,
    /// sans l'écrire dans le journal Bridget ni l'exposer comme conversation.
    fn set_private_profile_instructions(
        &mut self,
        _instructions: &str,
    ) -> Result<(), TransportError> {
        Err(TransportError::DeliveryFailed(
            "contexte privé de profil non pris en charge".to_string(),
        ))
    }

    fn set_resume_fallback(
        &mut self,
        _mission: &str,
        _context: String,
    ) -> Result<(), TransportError> {
        Err(TransportError::DeliveryFailed(
            "resume_session_missing".into(),
        ))
    }

    /// Reprise neutre: sans contrat attesté, le seul repli est explicitement
    /// reconstruit et l'implémentation ne peut pas appeler le fournisseur.
    fn resume_thread(&self, _provider_thread_id: &str) -> ManagedContinuation {
        continuation_fallback(
            self.provider_identity()
                .and_then(|identity| identity.provider_observation),
            ProviderOperation::Resume,
        )
    }

    /// Bifurcation neutre, soumise à la même fermeture par capacité.
    fn fork_thread(&self, _provider_thread_id: &str) -> ManagedContinuation {
        continuation_fallback(
            self.provider_identity()
                .and_then(|identity| identity.provider_observation),
            ProviderOperation::Fork,
        )
    }

    fn descriptor(&self) -> ManagedSessionDescriptor;
    fn process_id(&self) -> u32;
    fn activate_journal(
        &self,
        root: &Path,
        agent: &str,
        live_feed: Option<JournalLiveFeed>,
    ) -> std::io::Result<()>;
    /// Canal du writer unique, pour un diagnostic de fermeture avant la
    /// barrière Child, avec l'identité de session réellement écrite. Aucun
    /// second écrivain de fichier n'est autorisé ici.
    fn journal_writer(&self) -> Option<(JournalWriter, String)> {
        None
    }
    fn drain_events(&self) -> Vec<ManagedEvent>;
    /// Une implémentation qui ne peut pas attester son identité la laisse
    /// absente : le consommateur doit refuser les opérations qui la requièrent.
    fn provider_identity(&self) -> Option<ManagedProviderIdentity> {
        None
    }

    /// None pour les pilotes dont le démarrage vérifie déjà le fil.
    fn resume_confirmation(&self) -> Option<ResumeConfirmation> {
        None
    }

    /// Identifiant durable réutilisable par un nouvel enfant, distinct de
    /// l'identifiant de connexion du processus courant.
    fn durable_session_id(&self) -> Option<String> {
        self.provider_identity()?.provider_thread_id
    }

    /// La capacité se lit uniquement depuis la baseline associée à cette
    /// session. Son absence ferme le contrôle : le nom du fournisseur ne vaut
    /// pas capacité et un registre historique ne peut pas injecter un prompt.
    fn supports_operation(&self, operation: ProviderOperation) -> bool {
        self.provider_identity()
            .and_then(|identity| identity.provider_observation)
            .is_some_and(|observation| observation.supports(operation))
    }

    /// Compatibilité locale avec les appelants historiques de steering.
    fn supports_steering(&self) -> bool {
        self.supports_operation(ProviderOperation::Steer)
    }
    /// Retire uniquement une remise encore en file. Un pilote sans cette
    /// garantie refuse : ce défaut ne doit jamais appeler cancel_delivery.
    fn cancel_queued(&self, _message_id: &str, _reason: &str) -> bool {
        false
    }
    fn cancel_delivery(&self, message_id: &str, reason: &str) -> bool;
    fn stop(&self);
    /// Arrêt du seul fournisseur détenu par une mission native perdue.
    /// Certains pilotes doivent interrompre le tour avant leur drain gracieux.
    /// Le chemin ordinaire `stop` garde sa sémantique existante.
    fn stop_native_mission(&self, message_id: &str) {
        self.cancel_delivery(message_id, "wrapper natif arrêté");
        self.stop();
    }
    fn is_busy(&self) -> bool;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native155_managed_pilote_sans_implementation_refuse() {
        struct LegacySession;
        impl Transport for LegacySession {
            fn deliver(&mut self, _: &BridgetMessage) -> Result<(), TransportError> {
                Err(TransportError::DeliveryFailed("fixture".into()))
            }
            fn is_alive(&self) -> bool {
                false
            }
            fn connection_id(&self) -> &str {
                "fixture"
            }
        }
        impl ManagedSession for LegacySession {
            fn descriptor(&self) -> ManagedSessionDescriptor {
                ManagedSessionDescriptor {
                    transport: "fixture".into(),
                    mode: PresenceMode::Acp,
                    location: None,
                }
            }
            fn process_id(&self) -> u32 {
                0
            }
            fn activate_journal(
                &self,
                _: &Path,
                _: &str,
                _: Option<JournalLiveFeed>,
            ) -> std::io::Result<()> {
                Ok(())
            }
            fn drain_events(&self) -> Vec<ManagedEvent> {
                Vec::new()
            }
            fn cancel_delivery(&self, _: &str, _: &str) -> bool {
                false
            }
            fn stop(&self) {}
            fn is_busy(&self) -> bool {
                false
            }
        }
        let answer = ChildRequestAnswer {
            request_id: "request".into(),
            provider_session: "session".into(),
            turn_id: "turn".into(),
            provider_request_id: crate::protocol::ChildProviderRequestId::Number(155),
            decision: crate::protocol::ChildRequestDecision::Decline,
            answer: None,
            outcome: "refused:approval_method_unsupported".into(),
        };
        let mut session = LegacySession;
        assert!(matches!(session.answer_provider_request(&answer),
            Err(TransportError::DeliveryFailed(reason)) if reason == "child_requests_unsupported"));
    }

    #[test]
    fn enfant_reel_ignore_term_puis_int_ferme_le_groupe_sous_borne() {
        use std::io::{BufRead, BufReader};
        use std::os::unix::process::CommandExt;
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};
        let mut child = Command::new("/usr/bin/python3").args(["-c",
            "import signal,sys; signal.signal(signal.SIGTERM, signal.SIG_IGN); signal.signal(signal.SIGINT, lambda *_: sys.exit(0)); print('READY',flush=True); signal.pause()"])
            .stdout(Stdio::piped()).stderr(Stdio::null()).process_group(0).spawn().unwrap();
        let stdout = child.stdout.take().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let reader = std::thread::spawn(move || {
            let _ = tx.send(BufReader::new(stdout).lines().next());
        });
        let ready = rx.recv_timeout(Duration::from_secs(3));
        let started = Instant::now();
        let result = stop_owned_child(&mut child, true, Duration::from_secs(2));
        reader.join().unwrap();
        assert_eq!(ready.unwrap().unwrap().unwrap(), "READY");
        result.unwrap();
        assert!(started.elapsed() < Duration::from_secs(3));
        assert!(child.try_wait().unwrap().is_some());
        // Mutation : TERM seul laisserait ce véritable enfant vivant ;
        // wait() sans borne immobiliserait ce test au lieu de confirmer INT.
        // SAFETY: kill(pid, 0) est l'idiome POSIX de sonde d'existence ; aucun signal n'est envoyé.
        assert!(unsafe { libc::kill(-(child.id() as i32), 0) } < 0);
    }

    /// Un enfant qui finit pendant l'arrêt est un arrêt réussi. Sur macOS, l'instant
    /// entre sa fin et sa récolte répond EPERM : répéter pour passer par cette fenêtre.
    #[test]
    fn enfant_qui_finit_pendant_l_arret_est_confirme() {
        use std::os::unix::process::CommandExt;
        for attempt in 0..150u64 {
            let mut child = std::process::Command::new("/bin/sh")
                .args(["-c", ":"])
                .process_group(0)
                .spawn()
                .unwrap();
            std::thread::sleep(std::time::Duration::from_micros(attempt * 40));
            stop_owned_child(&mut child, true, std::time::Duration::from_secs(2))
                .unwrap_or_else(|error| panic!("essai {attempt} : {error}"));
        }
    }

    #[test]
    fn contexte_fournisseur_et_attente_restent_deux_faits_distincts() {
        let identity = ManagedProviderIdentity {
            provider_kind: "codex".to_string(),
            provider_session_id: Some("session-1".to_string()),
            provider_thread_id: Some("thread-1".to_string()),
            active_turn_id: Some("turn-1".to_string()),
            provider_item_id: Some("item-1".to_string()),
            capabilities_revision: Some("contrat-1".to_string()),
            provider_observation: None,
        };
        let event = ManagedEvent::internal(
            ManagedEventSource::CodexAppServer,
            Vec::new(),
            ManagedEventKind::ProviderContextObserved { identity },
        );
        assert!(matches!(
            event.kind,
            ManagedEventKind::ProviderContextObserved { identity }
                if identity.active_turn_id.as_deref() == Some("turn-1")
        ));
        let wait = ManagedWaitState::Approval {
            request_id: "approval-1".to_string(),
        };
        assert!(
            matches!(wait, ManagedWaitState::Approval { request_id } if request_id == "approval-1")
        );
    }
    #[test]
    fn reprise_sans_capacite_est_reconstruite_et_capacite_non_implantee_est_refusee() {
        assert!(matches!(
            continuation_fallback(None, ProviderOperation::Resume),
            ManagedContinuation::Reconstructed { reason } if reason == "resume_not_attested"
        ));
        let observed = ProviderObservation {
            binary_path: "/fixture/codex".to_string(),
            binary_version: "fixture".to_string(),
            binary_digest: "a".repeat(64),
            contract_version: "fixture-v1".to_string(),
            operations: vec![ProviderOperation::Resume],
        };
        assert!(matches!(
            continuation_fallback(Some(observed), ProviderOperation::Resume),
            ManagedContinuation::Refused { reason } if reason == "continuation_not_implemented"
        ));
    }

    #[test]
    fn resume339_repli_lie_uniquement_a_la_premiere_consigne() {
        let mut private = PrivateInstructions {
            profile: Some("profil".into()),
            fallback: Some(("mission".into(), "repli".into())),
        };
        assert_eq!(private.for_message("message").as_deref(), Some("profil"));
        assert_eq!(
            private.for_message("mission").as_deref(),
            Some("profil\n\nrepli")
        );
        assert_eq!(private.for_message("mission").as_deref(), Some("profil"));
    }
}
