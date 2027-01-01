//! Définitions des messages JSON du protocole daemon/wrapper.
//!
//! Deux directions :
//! - WrapperToDaemon : ce que le wrapper envoie au daemon
//! - DaemonToWrapper : ce que le daemon envoie au wrapper

#[path = "lineage_protocol.rs"]
mod lineage_protocol;
pub use lineage_protocol::*;
#[path = "native_permissions.rs"]
mod native_permissions;
pub use native_permissions::*;
#[path = "native_hook_profile.rs"]
mod native_hook_profile;
pub use native_hook_profile::*;

use bridget_core::BridgetMessage;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[path = "project_profile_protocol.rs"]
pub mod project_profile;
pub use project_profile::{
    PROJECT_PROFILE_CONTRACT_VERSION, ProjectProfileAgent, ProjectProfileOutcome,
    ProjectProfileProposal, ProjectProfileRefusal, ProjectProfileRequest, ProjectResourceKind,
    ProjectResourceRef, ProjectRuntimeView, ResolvedProjectAgent, ResolvedProjectProfile,
    ResolvedProjectResource,
};
/// Rôle négocié au début d'une connexion persistante avec le daemon.
///
/// L'absence de négociation reste implicitement un wrapper pour préserver les
/// agents 007 déjà déployés. Un client attach doit en revanche s'annoncer
/// explicitement avant toute souscription.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionRole {
    Wrapper,
    Attach,
    Client,
    Service,
    Worker,
}

/// Changement de présentation uniquement : l'identité vient de la connexion.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DisplayNameRequest {
    pub version: u8,
    pub display_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DisplayNameRefusal {
    InvalidRequest,
    IdentityUnavailable,
    NameConflict,
    RevisionConflict,
    StorageUnavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum DisplayNameOutcome {
    Applied {
        agent_id: String,
        display_name: String,
        revision: u64,
    },
    Rejected {
        reason: DisplayNameRefusal,
    },
}

/// Lecture durable du nom humain ; ne réserve ni ne prend une identité.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum DisplayNameResolution {
    Found { agent_id: String, active: bool },
    NotFound,
    Rejected { reason: DisplayNameRefusal },
}

/// Mode réel de présence d'un agent.
///
/// Cette information décrit le chemin d'attelage (et non le transport réseau)
/// qui a effectivement enregistré l'agent. Une absence conserve la
/// compatibilité des enregistrements antérieurs au champ et ne doit jamais
/// être interprétée par déduction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PresenceMode {
    Acp,
    Tmux,
    Cli,
}

impl PresenceMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Acp => "acp",
            Self::Tmux => "tmux",
            Self::Cli => "cli",
        }
    }
}

/// Déclaration filaire du canal de connexion.
///
/// Ces trois états ne sont pas interchangeables : un ancien producteur peut
/// omettre le champ sans invalider le dernier fait connu, tandis qu'un
/// producteur récent doit pouvoir déclarer explicitement que le canal est
/// inconnu. Sur le fil, ils deviennent respectivement une clé absente,
/// `channel: null` et `channel: "…"`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum ChannelReport {
    #[default]
    Omitted,
    Unknown,
    Known(String),
}

impl ChannelReport {
    pub const fn unknown() -> Self {
        Self::Unknown
    }

    pub fn reported(value: Option<String>) -> Self {
        match value {
            Some(value) => Self::Known(value),
            None => Self::Unknown,
        }
    }

    pub const fn is_omitted(&self) -> bool {
        matches!(self, Self::Omitted)
    }

    pub fn as_deref(&self) -> Option<&str> {
        match self {
            Self::Known(value) => Some(value),
            Self::Omitted | Self::Unknown => None,
        }
    }
}

impl From<Option<String>> for ChannelReport {
    fn from(value: Option<String>) -> Self {
        Self::reported(value)
    }
}

fn serialize_channel_report<S>(report: &ChannelReport, serializer: S) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
{
    match report {
        ChannelReport::Known(value) => serializer.serialize_str(value),
        ChannelReport::Unknown | ChannelReport::Omitted => serializer.serialize_none(),
    }
}

fn deserialize_channel_report<'de, D>(deserializer: D) -> Result<ChannelReport, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer).map(ChannelReport::reported)
}

/// Version actuellement publiée du contrat idempotent local.
pub const CLIENT_CONTRACT_VERSION: u16 = 1;
/// Version du contrat de service du guichet le service compagnon.
pub const SERVICE_CONTRACT_VERSION: u16 = 1;
/// Version du contrat local de registre de projets.
pub const PROJECT_REGISTRY_CONTRACT_VERSION: u16 = 1;
/// Version requise uniquement lorsqu'une délégation transporte une cible de
/// revue. Les autres opérations restent en v1 afin que `ServiceHello` et les
/// clients historiques ne négocient pas une capacité qu'ils n'utilisent pas.
pub const REVIEW_DELEGATE_CONTRACT_VERSION: u16 = 2;
/// Version de l'extension de faits attestés pour la coordination active.
///
/// Elle reste une capacité négociée du contrat de service v1 : les clients 015
/// qui ne la demandent pas ne reçoivent aucune trame 016.
pub const COORDINATION_EVENTS_VERSION: u16 = 1;
/// Version de la relève cursée de coordination. Elle complète, sans modifier,
/// l'émission historique v1.
pub const COORDINATION_STREAM_VERSION: u16 = 2;
/// Version du contrat d'état de contrôle du référent (SPEC-087) : pause de
/// l'autonomie et plafond d'objectifs auto-générés.
pub const CONTROL_STATE_CONTRACT_VERSION: u16 = 1;
/// Version du contrat de boîte de réception humaine (SPEC-087).
pub const HUMAN_INBOX_CONTRACT_VERSION: u16 = 1;

/// Une lettre du profil. Aucune commande ni autorité du relais.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProfileContact {
    pub display_name: String,
    pub address: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PersonalPacket {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub return_address: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub self_wake: bool,
    pub delivery: String,
    pub sender: String,
    pub reference: String,
    pub body: String,
}

/// Le poste n'envoie ni identité d'opérateur ni chemin de projet au maître.
/// Version de consultation uniquement. Une mutation de réglage ne passe pas ici.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DesktopLimitsQuery {
    pub rule: String,
    pub target: DesktopLimitTarget,
    pub operation: DesktopLimitRead,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "level", rename_all = "snake_case", deny_unknown_fields)]
pub enum DesktopLimitTarget {
    Instance {},
    Project {},
    Profile {
        profile: String,
        generation: i64,
        address: String,
        revision: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        work: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum DesktopLimitRead {
    Read {},
    Preview {
        revision: u64,
        choice: serde_json::Value,
    },
}

/// Seule la liaison authentifiée du projet peut demander une réservation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DesktopAddressRequest {
    pub profile: String,
    pub generation: i64,
    pub operation: DesktopAddressOperation,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum DesktopAddressOperation {
    Discussion {
        request: HumanThreadViewAction,
    },
    PublishContact {
        address: String,
        revision: i64,
        display_name: String,
    },
    ScheduleWake {
        address: String,
        revision: i64,
        schedule: String,
        due: i64,
        label: String,
    },
    CancelWake {
        address: String,
        revision: i64,
        schedule: String,
        due: i64,
    },
    CollectWake {
        address: String,
        revision: i64,
        schedule: String,
    },
    ConfirmWake {
        address: String,
        revision: i64,
        schedule: String,
    },
    Pending {
        after: Option<String>,
    },
    Reserve,
    Read,
    Archive {
        address: String,
        revision: i64,
    },
    Restore {
        address: String,
        revision: i64,
    },
    Collect {
        address: String,
        revision: i64,
    },
    Confirm {
        address: String,
        revision: i64,
        delivery: String,
    },
}

/// Capacité optionnelle du client idempotent. L'énumération fermée évite une
/// dégradation silencieuse lorsqu'un client demande une capacité inconnue.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientCapability {
    /// Contrôle limité d'une boucle264 ; ne confère aucune identité d'agent.
    LoopControlV1,
    UserInputV1,
    MobileAdministrationV1,
    MobileOperationsV1,
    RemoteWorkerV1,
    HumanLineageViewV1,
    HumanLineageWatchV1,
    HumanLineageCancelV1,
    /// Composition humaine d'un tour enfant : écriture dédiée, jamais déduite
    /// de l'annulation ni de la consultation.
    HumanLineageComposeV1,
    /// Ajout de lecteurs, distinct des publications et des sollicitations.
    ThreadMembersV1,
    /// Invalidation humaine sans contenu, distincte des observations agents.
    HumanThreadWatchV1,
    /// Consultation humaine bornée, sans identité ni action d'agent.
    HumanThreadViewV1,
    /// Consultation humaine récente ; distincte de l'ordre technique145.
    HumanThreadViewRecentV1,
    CommunicationProjectsV1,
    DesktopThreadProjectV1,
    DesktopAddressV1,
    DesktopLimitsReadV1,
    SendIdempotent,
    /// Dépôt silencieux251 ; doit être négocié avant toute émission.
    SendInformationV1,
    Lookup,
    ExecutionControlV1,
    /// Lecture de file filtrée par les droits ; aucune mutation implicite.
    QueueListV1,
    QueueEditV1,
    ProjectRoundPolicyV1,
    /// Lecture et mutation de l'état de contrôle du référent, lecture et
    /// résolution de la boîte de réception. La façade MCP ne la demande jamais.
    ControlStateV1,
    /// Admission automatique163, distincte de Delegate explicite.
    AutoDelegateV1,
    /// Contrat de lecture168, sans identité d'agent ni mutation.
    RoutingCatalogueV1,
    ProviderCatalogueV1,
    SpecialistsV1,
    AgentTrackingV1,
    /// Admission de flotte168 : reste distincte de la forme163.
    AutoDelegateV2,
}

/// Mandat explicite d'une boucle ; le secret n'est jamais un champ du message.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum LoopControlRequest {
    Authorize {
        token: String,
        issuer_scope: String,
        project: CommunicationProject,
        targets: Vec<String>,
        intent: bridget_core::MessageIntent,
    },
    Use {
        token: String,
    },
    Revoke {
        token: String,
    },
}

impl std::fmt::Debug for LoopControlRequest {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("LoopControlRequest(<secret omis>)")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum LoopControlOutcome {
    Authorized {
        grant_id: String,
    },
    /// Preuve liée pour consulter un reçu ; ne prouve pas un droit d'émission actif.
    Bound {
        grant_id: String,
    },
    Revoked {
        grant_id: String,
    },
    Refused {
        code: String,
        recovery: String,
    },
}

/// Édition finale de file159B ; aucune phase intermédiaire n'est publique.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueEditAction {
    Cancel,
    Reorder,
    Promote,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueEditState {
    Applied,
    Refused,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueEditEffect {
    Unconfirmed,
}

/// Commande neutre et versionnée du plan de contrôle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionControlOperation {
    QueueOnly,
    TriggerTurn,
    SteerCurrent,
    Interrupt,
    PauseQueue,
    ResumeQueue,
    CancelQueued,
}

/// Commande de contrôle rejouable, toujours corrélée à une exécution Bridget.
///
/// Le message est présent uniquement pour une opération qui injecte du texte
/// dans un tour fournisseur. Les opérations sans prompt le laissent absent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExecutionControlCommand {
    pub version: u16,
    pub command_id: String,
    pub execution_id: String,
    pub generation: u64,
    pub revision: u64,
    pub operation: ExecutionControlOperation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<BridgetMessage>,
}

/// Refus fermé : une commande absente de la négociation ne devient jamais un
/// best effort fondé sur le nom du fournisseur.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionControlRefusal {
    CapabilityNotNegotiated,
    CapabilityUnavailable,
    GenerationMismatch,
    RevisionMismatch,
    ExecutionNotFound,
    TerminalExecution,
    InvalidCommand,
    TargetUnavailable,
    MessageRequired,
    CrossProjectReasonRequired,
    InvalidCrossProjectReason,
    NotPermitted,
}

/// Issue publique immédiate d'une commande de contrôle.
///
/// `OutcomeUnknown` indique la remise au wrapper sans résultat connu. `Accepted`
/// ou `Refused` ne sont publiés qu'après son accusé durable. L'issue fournisseur
/// reste une transition d'exécution corrélée, pas une promesse.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionControlOutcome {
    Accepted,
    Refused(ExecutionControlRefusal),
    OutcomeUnknown,
}

/// Issue technique d une politique d autonomie. Ces états ne portent aucune
/// décision de mission : ils expliquent uniquement pourquoi Bridget ne crée
/// pas de tour supplémentaire.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionBudgetOutcome {
    Paused,
    Blocked,
    UsageLimit,
    BudgetLimit,
    Terminated,
}

/// Transition runtime corrélée à une exécution Bridget.
///
/// Les identifiants fournisseur restent hors de cette trame : le wrapper ne
/// rapporte que le fait déjà normalisé par son adaptateur et le daemon vérifie
/// état, révision et génération avant toute écriture durable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExecutionStateTransition {
    pub execution_id: String,
    pub generation: u64,
    pub expected_state: String,
    pub expected_revision: u64,
    pub next_state: String,
    pub reason: String,
    pub observed_at: i64,
}

/// Référence fournisseur attestée, attachée à une exécution Bridget précise.
///
/// Elle est distincte d'une transition d'état : le daemon vérifie le propriétaire
/// et la génération avant de la persister et ne l'emploie jamais pour déduire
/// une décision métier.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExecutionProviderContext {
    pub execution_id: String,
    pub generation: u64,
    pub provider_kind: String,
    pub execution_path: String,
    pub observation: ProviderObservation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_turn_id: Option<String>,
    pub observed_at: i64,
}

/// Corrélation Bridget d'une remise aval idempotente.
///
/// Le champ reste optionnel dans `DeliverIdempotent` afin que les remises
/// historiques sans plan d'exécution conservent exactement leur comportement.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExecutionDeliveryContext {
    pub execution_id: String,
    pub generation: u64,
    pub revision: u64,
}

/// Capacité explicitement négociée par un service local.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceCapability {
    GuichetV1,
    /// Registre local Bridget, exclusivement négocié par le service compagnon.
    ProjectRegistryV1,
    ProjectProfilesV1,
    CoordinationEventsV1,
    /// Relève bornée et cursée des faits 016. La v1 reste disponible pour les
    /// consommateurs qui n'ont besoin que du rejeu initial historique.
    CoordinationEventsV2,
    /// Dépôt d'items dans la boîte de réception humaine, relève et
    /// acquittement des décisions du référent (SPEC-087).
    HumanInboxV1,
}

/// Backend d'exécution admis par le registre de projets.
///
#[path = "project_registry_protocol.rs"]
mod project_registry_protocol;
pub use project_registry_protocol::*;

#[path = "heavy_work_protocol.rs"]
mod heavy_work_protocol;
pub use heavy_work_protocol::*;

/// Version du contrat local de politique de ronde par projet.
pub const PROJECT_ROUND_POLICY_CONTRACT_VERSION: u16 = 1;

/// Opération fermée du contrôle de ronde. Les lectures ne modifient jamais la
/// politique et les mutations exigent la génération exacte de la liaison.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectRoundOperation {
    List,
    Status,
    Enable,
    Disable,
}

/// Requête locale corrélée. project_id est absent uniquement pour List et la
/// génération est obligatoire uniquement pour Enable et Disable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectRoundRequest {
    pub contract_version: u16,
    pub command_id: String,
    pub issued_at: i64,
    pub deadline_at: i64,
    pub operation: ProjectRoundOperation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binding_generation: Option<u64>,
}

/// Refus fermé du contrôle de ronde, sans chemin hôte ni détail fournisseur.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectRoundRefusal {
    InvalidContract,
    PolicyDisabled,
    InvalidRequest,
    IdempotencyExpired,
    PeerUidMismatch,
    ProjectNotFound,
    ProjectInactive,
    BindingGenerationMismatch,
    EnvelopeMismatch,
    StoreUnavailable,
    /// La pause de l'autonomie est active : aucun réveil n'est émis (SPEC-087).
    ControlPaused,
}

/// Résultat opératoire fermé du dernier passage effectivement admis par la
/// politique. Il décrit la remise de la ronde, jamais la réponse d'un agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectRoundDispatchState {
    Deposited,
    Refused,
    Indeterminate,
}

/// Projection effective. configured distingue une désactivation explicite de
/// l'état sûr par défaut, lui aussi disabled.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectRoundProjection {
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binding_generation: Option<u64>,
    pub active: bool,
    pub configured: bool,
    pub enabled: bool,
    pub revision: u64,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_occurrence_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_dispatch_state: Option<ProjectRoundDispatchState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_dispatch_observed_at: Option<i64>,
}

/// Issue rejouable d'une commande de politique.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectRoundOutcome {
    pub contract_version: u16,
    pub command_id: String,
    pub operation: ProjectRoundOperation,
    pub policies: Vec<ProjectRoundProjection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<ProjectRoundRefusal>,
    pub observed_at: i64,
}

/// Période canonique de la ronde globale. L'occurrence est calculée par le
/// client, puis contrôlée par le daemon avant toute remise.
pub const PROJECT_ROUND_INTERVAL_SECS: i64 = 7 * 60;

/// Demande interne d'émission d'une occurrence pour une cible déjà sélectionnée.
/// La référence projet est structurée et ne peut pas être déduite du texte.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectRoundDispatchRequest {
    pub contract_version: u16,
    pub occurrence_at: i64,
    pub project: ProjectReference,
}

/// Issue d'une occurrence projet. Le résultat de remise reste celui du socle
/// idempotent commun aux fournisseurs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectRoundDispatchOutcome {
    pub contract_version: u16,
    pub occurrence_at: i64,
    pub project: ProjectReference,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue: Option<IdempotencyIssue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<ProjectRoundRefusal>,
    pub observed_at: i64,
}

/// Opération locale explicitement bornée sur l'environnement Docker d'un projet.
/// Elle n'accepte ni argument Docker, ni chemin hôte, ni image fournie par l'appelant.
pub const PROJECT_RUNTIME_CONTRACT_VERSION: u16 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectRuntimeOperation {
    ActivateDocker,
    Prepare,
    Status,
    Stop,
    Remove,
    Recreate,
    SwitchBackend,
}

/// Requête locale versionnée du pilote d'environnement. Seul le daemon lit la
/// liaison durable et la politique hôte fermée correspondante.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectRuntimeRequest {
    pub contract_version: u16,
    pub command_id: String,
    pub issued_at: i64,
    pub deadline_at: i64,
    pub operation: ProjectRuntimeOperation,
    pub project_id: String,
    /// Verrou optimiste obligatoire pour `activate_docker`. Les opérations
    /// historiques conservent leur contrat et n'envoient pas ce champ.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_binding_generation: Option<u64>,
    /// Référence fermée vers une politique déjà présente sur le serveur.
    /// Aucune image, option Docker ou chemin n'est accepté ici.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_version: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<ResolvedProjectProfile>,
}

/// Refus fermé du pilote Docker, sans détail de commande ni chemin local.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectRuntimeRefusal {
    InvalidContract,
    InvalidProjectId,
    IdempotencyExpired,
    PeerUidMismatch,
    ProjectNotDocker,
    ProjectNotFound,
    PolicyUnavailable,
    BindingGenerationMismatch,
    ActivationFailed,
    EnvironmentBusy,
    PrepareFailed,
    RecreateFailed,
    StoreUnavailable,
}

/// Projection d'exploitation d'un environnement. Les références de racine,
/// les identifiants complets de conteneur et les détails Docker restent privés
/// au daemon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectRuntimeOutcome {
    pub contract_version: u16,
    pub command_id: String,
    pub project_id: String,
    pub operation: ProjectRuntimeOperation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binding_generation: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_policy: Option<ProjectRuntimePolicyReference>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<ProjectRuntimeRefusal>,
    pub observed_at: i64,
}

/// Refus structurés de la frontière réservée aux services.
/// Version fermée du handshake du socket privé d'un environnement Docker.
pub const RUNTIME_INGRESS_CONTRACT_VERSION: u16 = 1;

/// Preuve déclarée par le wrapper avant toute inscription sur l'ingress privé.
/// Le daemon compare chaque champ à l'environnement durable et à la réservation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuntimeIngressHandshake {
    pub contract_version: u16,
    pub project_id: String,
    pub binding_generation: u64,
    pub container_id: String,
    pub environment_epoch: u64,
    pub agent_generation: u64,
    pub instance_id: String,
}

/// Refus fermé de l'ingress. Aucune information de chemin hôte ou Docker n'est
/// rendue au conteneur.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeIngressRefusal {
    InvalidContract,
    IdentityMismatch,
    GenerationMismatch,
    EnvironmentEpochStale,
    ReservationMissing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ServiceRefusal {
    RoleHandshakeRequired,
    ServiceRoleRequired,
    NegotiationRequired,
    AlreadyNegotiated,
    UnsupportedVersion {
        supported_versions: Vec<u16>,
    },
    InvalidIssuerScope,
    ReservedServiceRequired,
    InvalidEnvelope,
    CapabilityRequired,
    MessageOutsideServiceRole,
    TransitionInvalid,
    CanonicalBytesMismatch,
    IdempotencyExpired,
    ClaimStale,
    DeclaredSenderMismatch,
    ReservedTargetRequired,
    InvalidIssuedAt,
    FrameTooLarge,
    GreffeAuthorizationDenied,
    /// Une origine humaine ou un focus a été fourni par un émetteur qui n'est
    /// pas le principal humain. Seul le daemon fabrique cette origine.
    HumanOriginForbidden,
}

/// Opérations fermées que Bridget peut déposer dans le guichet le service compagnon.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceRequestOperation {
    DeliveryReport,
    MissionStatus,
    DeadlineQuestion,
    Delegate,
    RegistreAdd,
    ObjectiveClose,
}

/// Verdict fermé d'une revue. Le transport conserve le fait déclaré ; seule
/// la greffe le service compagnon décide s'il correspond au mandat durable.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewVerdict {
    Approve,
    ApproveWithChanges,
    Amender,
    Stop,
}

impl ReviewVerdict {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Approve => "approve",
            Self::ApproveWithChanges => "approve_with_changes",
            Self::Amender => "amender",
            Self::Stop => "stop",
        }
    }
}

/// Cible Git gelée dans un mandat de revue.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReviewTarget {
    pub target_ref: String,
    pub expected_head: String,
}

impl ReviewTarget {
    /// Sépare `<remote>/<branche>` après validation de la forme fermée.
    pub fn remote_and_branch(&self) -> Option<(&str, &str)> {
        let (remote, branch) = self.target_ref.split_once('/')?;
        valid_git_remote(remote)
            .then_some(())
            .and_then(|_| valid_git_branch(branch).then_some((remote, branch)))
    }

    pub fn is_valid(&self) -> bool {
        self.remote_and_branch().is_some() && is_canonical_git_sha(&self.expected_head)
    }
}

/// Observations Git produites par le binaire de dépôt, jamais fournies comme
/// valeurs libres pour `measured_head` ou `observed_target_head`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReviewVerdictEvidence {
    pub verdict: ReviewVerdict,
    pub target_ref: String,
    pub expected_head: String,
    pub measured_head: String,
    pub observed_target_head: String,
}

impl ReviewVerdictEvidence {
    pub fn is_valid(&self) -> bool {
        ReviewTarget {
            target_ref: self.target_ref.clone(),
            expected_head: self.expected_head.clone(),
        }
        .is_valid()
            && is_canonical_git_sha(&self.measured_head)
            && is_canonical_git_sha(&self.observed_target_head)
    }
}

pub fn is_canonical_git_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn valid_git_remote(remote: &str) -> bool {
    !remote.is_empty()
        && remote.len() <= 128
        && remote
            .bytes()
            .next()
            .is_some_and(|byte| byte.is_ascii_alphanumeric())
        && remote
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn valid_git_branch(branch: &str) -> bool {
    !branch.is_empty()
        && branch.len() <= 383
        && !branch.starts_with(['-', '/', '.'])
        && !branch.ends_with(['/', '.'])
        && branch != "@"
        && !branch.contains("..")
        && !branch.contains("@{")
        && !branch.contains("//")
        && !branch
            .bytes()
            .any(|byte| byte <= b' ' || byte == 0x7f || b"~^:?*[\\".contains(&byte))
        && branch
            .split('/')
            .all(|part| !part.is_empty() && !part.starts_with('.') && !part.ends_with(".lock"))
}

/// Message humain tel que le daemon l'a observé au ledger avant de fabriquer
/// l'attestation d'origine (SPEC-087). Ce n'est pas une preuve d'identité :
/// c'est le fait causal scellé, pour qu'il ne soit ni inventé ni rejoué.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ObservedHumanMessageFrame {
    pub message_id: String,
    pub ts: i64,
    pub sender: String,
    pub target: String,
    pub body: String,
}

/// SHA-256 en hexadécimal minuscule.
pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Scellé du contenu d'un message humain observé. Même algorithme que
/// `service compagnon : sceau de contenu de message humain` (préfixe, champs préfixés par
/// leur longueur, horodatage en big-endian) : le daemon scelle, service compagnon
/// vérifie, et les deux doivent produire le même octet.
pub fn human_message_content_seal(observed: &ObservedHumanMessageFrame) -> String {
    use sha2::{Digest, Sha256};
    let mut digest = Sha256::new();
    digest.update(b"bridget/human-origin-seal/v1");
    for field in [
        observed.message_id.as_bytes(),
        observed.sender.as_bytes(),
        observed.target.as_bytes(),
        observed.body.as_bytes(),
    ] {
        digest.update((field.len() as u64).to_be_bytes());
        digest.update(field);
    }
    digest.update(observed.ts.to_be_bytes());
    digest
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Attestation d'origine humaine portée par un dépôt de délégation. Elle est
/// fabriquée uniquement par le daemon et rejouée par le service compagnon contre ses cinq
/// vérifications (`ObjectiveOpeningPermit::human_request`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HumanOriginAttestationFrame {
    pub version: u16,
    pub issuer_scope: String,
    pub canonical_request_sha256: String,
    pub signature: String,
}

/// Provenance fermée d'un dépôt de délégation. Absente : ouverture automatique.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum DelegateOrigin {
    Human {
        message_id: String,
        observed: ObservedHumanMessageFrame,
        attestation: HumanOriginAttestationFrame,
    },
}

/// Conduite quand un focus existe déjà au moment d'en demander un autre.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FocusConflictPolicy {
    Replace,
    Queue,
}

/// Demande de focus : l'objectif ouvert devient prioritaire pour ce projet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DelegateFocus {
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_conflict: Option<FocusConflictPolicy>,
}

/// État de contrôle du référent, projeté par le daemon (SPEC-087).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ControlStateFrame {
    pub version: u16,
    pub generation: u64,
    pub paused: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused_since: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pause_reason: Option<String>,
    pub auto_objectives_cap: u32,
    /// SPEC-088 : posture de lancement des agents gérés. Additif : un daemon
    /// antérieur ne l'émet pas ; `None` = inconnu, jamais une valeur permissive.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_posture: Option<AgentPosture>,
    /// SPEC-088 : réassignation automatique admise. `None` = inconnu ⇒ différé.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_reassignment: Option<bool>,
    pub updated_at: i64,
}

/// Postures de lancement que Bridget sait produire (SPEC-088, FR-016) :
/// définition normale du registre, ou définition de découverte en lecture
/// seule. Pas de troisième valeur tant qu'aucune n'est attestée.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentPosture {
    Discovery,
    Complete,
}

impl AgentPosture {
    pub fn as_sql(self) -> &'static str {
        match self {
            Self::Discovery => "discovery",
            Self::Complete => "complete",
        }
    }

    pub fn from_sql(raw: &str) -> Option<Self> {
        match raw {
            "discovery" => Some(Self::Discovery),
            "complete" => Some(Self::Complete),
            _ => None,
        }
    }
}

/// Projection minimale du focus courant, publiée par le service compagnon dans Bridget.
/// Le daemon la conserve et la relit, mais ne consulte jamais la base le service compagnon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ControlFocusFrame {
    pub objective_id: String,
    pub goal: String,
    pub project_id: String,
    pub updated_at: i64,
}

/// Ligne du journal des mutations de contrôle, relisible par la CLI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ControlEventFrame {
    pub at: i64,
    pub actor: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub generation_after: u64,
}

/// Refus fermé d'une mutation de l'état de contrôle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ControlStateRefusal {
    HumanPrincipalRequired,
    GenerationMismatch { current: u64 },
    BudgetOutOfRange { min: u32, max: u32 },
    NothingToChange,
    StoreUnavailable,
    UnsupportedVersion,
    CapabilityRequired,
}

/// Refus fermé du contrôle humain des délégations (session158A).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelegationControlRefusal {
    UnsupportedVersion,
    InvalidRequest,
    NegotiationRequired,
    CapabilityNotNegotiated,
    HumanActorRequired,
    TaskUnavailable,
    StoreUnavailable,
}

/// Type fermé d'un item de la boîte de réception humaine.
///
/// Le libellé SQL est dérivé du nom de fil par serde : une seule source pour
/// le `CHECK (kind IN (…))` de la table et pour la trame. `ALL` reste la seule
/// liste littérale ; `as_sql` est exhaustif par construction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HumanInboxKind {
    InterventionRequired,
    ChainExhausted,
    ReviewVerdictPending,
    ActivationApproval,
    BudgetReached,
    ReplyDebt,
    FocusWaitingAgent,
    ObjectVanished,
    HumanRouteReplaced,
}

impl HumanInboxKind {
    pub const ALL: [Self; 9] = [
        Self::InterventionRequired,
        Self::ChainExhausted,
        Self::ReviewVerdictPending,
        Self::ActivationApproval,
        Self::BudgetReached,
        Self::ReplyDebt,
        Self::FocusWaitingAgent,
        Self::ObjectVanished,
        Self::HumanRouteReplaced,
    ];

    /// Libellé de fil et de colonne SQL, identique par construction.
    pub fn as_sql(self) -> &'static str {
        match self {
            Self::InterventionRequired => "intervention_required",
            Self::ChainExhausted => "chain_exhausted",
            Self::ReviewVerdictPending => "review_verdict_pending",
            Self::ActivationApproval => "activation_approval",
            Self::BudgetReached => "budget_reached",
            Self::ReplyDebt => "reply_debt",
            Self::FocusWaitingAgent => "focus_waiting_agent",
            Self::ObjectVanished => "object_vanished",
            Self::HumanRouteReplaced => "human_route_replaced",
        }
    }

    /// Clause `IN ('…', …)` prête pour un `CHECK`, dérivée de `ALL`.
    pub fn sql_in_clause() -> String {
        let quoted: Vec<String> = Self::ALL
            .iter()
            .map(|kind| format!("'{}'", kind.as_sql()))
            .collect();
        format!("IN ({})", quoted.join(", "))
    }

    pub fn from_sql(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.as_sql() == value)
    }
}

/// État fermé d'un item de boîte.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HumanInboxState {
    Open,
    Resolved,
    ClosedSelf,
}

/// Producteur d'un item : celui qui relèvera la décision.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HumanInboxProducer {
    Daemon,
    Guichet,
}

/// Référence vers l'objet concerné par un item. Tous les champs sont
/// optionnels : un item de reprise de route n'a ni objectif ni délégation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HumanInboxSubject {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub objective_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
}

/// Décision prise par le référent sur un item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HumanInboxDecision {
    pub decision_id: String,
    pub choice: String,
    pub actor: String,
    pub at: i64,
}

/// Item de boîte projeté vers un client humain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HumanInboxItemFrame {
    pub id: String,
    pub dedup_key: String,
    pub kind: HumanInboxKind,
    pub subject: HumanInboxSubject,
    /// Résumé lisible et faits utiles, texte JSON borné par le daemon.
    pub context: String,
    pub options: Vec<String>,
    pub state: HumanInboxState,
    pub producer: HumanInboxProducer,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<i64>,
    pub occurrences: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<HumanInboxDecision>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acked_at: Option<i64>,
}

/// Décision non encore acquittée par son producteur.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HumanInboxPendingDecision {
    pub decision_id: String,
    pub item_id: String,
    pub dedup_key: String,
    pub kind: HumanInboxKind,
    pub subject: HumanInboxSubject,
    pub choice: String,
    pub at: i64,
}

/// Filtre de liste de la boîte.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HumanInboxListFilter {
    Open,
    All,
}

/// Refus fermé d'une opération de boîte.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum HumanInboxRefusal {
    HumanPrincipalRequired,
    CapabilityRequired,
    UnsupportedVersion,
    InvalidRequest,
    UnknownItem,
    AlreadyResolved,
    ChoiceNotOffered,
    StoreUnavailable,
}

/// Charge canonique d'un dépôt de guichet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
// `Delegate` porte l'attestation humaine et le focus dans la trame publique.
// Les boxer modifierait l'API Rust sans changer les octets sur le fil ; ce coût
// n'est pas justifié pour une charge rare, contrôlée et durable.
#[allow(clippy::large_enum_variant)]
pub enum ServiceRequestPayload {
    DeliveryReport {
        objective_id: String,
        delegation_id: String,
        delivery_hash: String,
        in_reply_to: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        review_verdict: Option<ReviewVerdictEvidence>,
    },
    Delegation {
        delegation_id: String,
    },
    Delegate {
        goal: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        review_target: Option<ReviewTarget>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        explicit_target: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        required_tags: Vec<String>,
        duration: GuichetDurationClass,
        suite: ServiceSuiteDeclaration,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        depends_on: Vec<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        references: Vec<String>,
        /// Fabriquée par le daemon pour le principal humain ; refusée sinon.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        origin: Option<DelegateOrigin>,
        /// Demande de focus, valide uniquement avec une origine humaine.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        focus: Option<DelegateFocus>,
    },
    RegistreAdd {
        line: String,
    },
    ObjectiveClose {
        objective_id: String,
        reason: String,
    },
}

impl ServiceRequestPayload {
    /// Version minimale que le producteur doit annoncer pour cette charge.
    ///
    /// Le daemon valide séparément la paire version/charge : cette méthode
    /// évite seulement que les producteurs CLI et MCP divergent.
    pub fn required_contract_version(&self) -> u16 {
        match self {
            Self::Delegate {
                review_target: Some(_),
                ..
            }
            | Self::Delegate {
                origin: Some(_), ..
            }
            | Self::Delegate { focus: Some(_), .. } => REVIEW_DELEGATE_CONTRACT_VERSION,
            _ => SERVICE_CONTRACT_VERSION,
        }
    }
}

/// Déclaration de suite structurée : aucune valeur libre ne peut jouer le rôle
/// de preuve. Un objectif nommé reste un identifiant vérifiable côté maître.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ServiceSuiteDeclaration {
    Aucune,
    Objectif { objective_id: String },
}

/// Issue fermée qu'un service compagnon atteste au guichet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GuichetOutcome {
    Accepted,
    RequestAlreadyTerminal,
    RecipientUnavailable,
    Refused,
}

/// Motif fermé d'un refus déterministe rendu par le service compagnon après la relève.
///
/// Il décrit une demande bien formée mais impossible à appliquer au registre
/// local. Une corruption du store ou une erreur de transport ne passe jamais
/// par cette voie : ces situations restent des erreurs techniques.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GuichetRefusalReason {
    DelegationMissing,
    RelationInvalid,
    EnvelopeMismatch,
    ReviewVerdictRequired,
    ReviewVerdictUnexpected,
    ReviewMandateMismatch,
    TargetHeadMoved,
    TargetHeadMovedAndMeasuredHeadMismatch,
    MeasuredHeadMismatch,
    SuiteNoneWithUnclassifiedCitation,
    OperationNotAvailable,
    MutationInvalid,
    TargetUnavailable,
    ObjectiveMissing,
    ObjectiveAlreadyClosed,
    AuthorizationDenied,
    /// L'attestation d'origine humaine n'a pas passé les vérifications de
    /// le service compagnon, ou un focus a été demandé sans origine humaine valide. Code
    /// public unique : la garde précise reste dans le journal le service compagnon.
    HumanOriginInvalid,
    /// Le plafond de création automatique est atteint. Les deux valeurs sont
    /// attestées par le service compagnon au moment du refus, elles ne sont jamais déduites
    /// par Bridget lors de l'affichage ou d'un rejeu.
    BudgetReached {
        cap: u32,
        open: u32,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GuichetDelegateMutationStatus {
    Created,
    WaitingForAgent,
    SelectionRequired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GuichetRegistreAddStatus {
    Appended,
    IdempotentNoop,
}

/// Fait terminal attesté uniquement par Bridget pour une demande du guichet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GuichetLifecycleState {
    Answered,
    Cancelled,
    TimedOut,
}

/// Fait de coordination transport attesté exclusivement par Bridget.
///
/// Cette énumération est volontairement fermée : le service compagnon ne déduit jamais une
/// relance d'un texte ou d'une échéance locale, et une valeur future exige une
/// capacité/version explicitement négociée.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CoordinationEventKind {
    ReminderSent,
}

/// Charge canonique d'une réponse le service compagnon. L'ordre de déclaration est l'ordre
/// filaire normatif du contrat 015.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum GuichetReplyPayload {
    DeliveryReport {
        objective_id: String,
        delegation_id: String,
        delivery_hash: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        review_verdict: Option<ReviewVerdictEvidence>,
    },
    MissionStatus {
        delegation_id: String,
        objective_id: String,
        coordination_state: GuichetCoordinationState,
        local_delivery: GuichetLocalDelivery,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        transport_observation: Option<GuichetTransportObservation>,
        freshness: GuichetFreshness,
    },
    DeadlineQuestion {
        delegation_id: String,
        duration_class: GuichetDurationClass,
        deadline_at: i64,
    },
    Delegate {
        status: GuichetDelegateMutationStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        objective_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        delegation_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        participant: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        candidates: Vec<String>,
        waiting_on_prerequisites: bool,
        replayed: bool,
    },
    RegistreAdd {
        status: GuichetRegistreAddStatus,
        constat_id: String,
    },
    ObjectiveClose {
        objective_id: String,
        decision_id: String,
        replayed: bool,
    },
    /// Refus fermé sans projection inventée quand les faits locaux demandés
    /// par la requête n'existent pas ou ne sont pas corrélés.
    Refused {
        operation: ServiceRequestOperation,
        reason: GuichetRefusalReason,
    },
}

/// Projection fermée d'une coordination le service compagnon : Bridget la transporte sans
/// jamais en déduire ni la compléter.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GuichetCoordinationState {
    Open,
    EnCoordination,
    AEvaluer,
    Synthetise,
    Clos,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GuichetLocalDeliveryState {
    Pending,
    Accepted,
    OutcomeUnknown,
    Rejected,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GuichetLocalDelivery {
    pub state: GuichetLocalDeliveryState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_at: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GuichetTransportState {
    Connected,
    Unavailable,
    Gap,
    Ended,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GuichetTransportObservation {
    pub state: GuichetTransportState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_state: Option<String>,
    pub observed_at: i64,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subscription_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GuichetFreshness {
    Fresh,
    Gap,
    Ended,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GuichetDurationClass {
    Courte,
    Normale,
    Longue,
}

/// Refus structurés de la frontière publique client.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ClientRefusal {
    RoleHandshakeRequired,
    ClientRoleRequired,
    NegotiationRequired,
    AlreadyNegotiated,
    UnsupportedVersion { supported_versions: Vec<u16> },
    InvalidIssuerScope,
    ActiveScopeLimit,
    CapabilityNotNegotiated,
    MessageOutsideClientRole,
}

/// Table fermée des refus d'un ordre de lancement géré par le daemon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SpawnRefusal {
    /// Le daemon joint son instantané du registre : le CLI ne relit jamais le
    /// fichier utilisateur et ne peut donc pas présenter une liste divergente.
    UnknownType {
        #[serde(default)]
        requested_type: String,
        #[serde(default)]
        known_types: Vec<String>,
        #[serde(default)]
        registry: String,
    },
    CommandMissing {
        command: String,
        registry: String,
    },
    /// La définition figée ne déclare pas la capacité indispensable au
    /// lancement demandé. Ce refus intervient avant toute réservation de
    /// lancement neuve et avant tout processus.
    UnsupportedCapability {
        agent_type: String,
        model: String,
        capability: String,
    },
    BillingGuard {
        variable: String,
    },
    NameActive,
    EnvUnfit {
        detail: String,
    },
    /// Le répertoire de travail est absent **du système de fichiers où le
    /// daemon a cherché**. Les deux hôtes sont portés par le refus : un
    /// opérateur fédéré cherchait du mauvais côté du tunnel faute de savoir
    /// quelle machine avait rendu le verdict.
    ///
    /// `#[serde(default)]` : un daemon antérieur sérialise `{}`, le champ
    /// devient vide et le rendu dit « machine non attestée ».
    CwdGone {
        #[serde(default)]
        searched_on: String,
        #[serde(default)]
        requested_from: String,
    },
    /// Le `cwd` d'un lancement projet ne correspond ni à la racine liée ni à
    /// un worktree Git rattaché à cette racine. Aucun chemin hôte n'est révélé
    /// au demandeur.
    ProjectCwdMismatch {
        project_id: String,
    },
    /// Refus historique conservé sur le fil : dans le cœur communication,
    /// toute nouvelle exécution exigeant le runtime projet est indisponible.
    /// Une ancienne référence n'est jamais convertie en lancement hôte.
    DockerRuntimeUnavailable {
        project_id: String,
    },
    NegotiationFailed {
        detail: String,
    },
    SpawnTimeout,
    QuotaExceeded {
        limit: usize,
    },
    DaemonRecovering,
    IdempotencyExpired,
}

/// Résultat synchrone et fermé d'un ordre d'arrêt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StopOutcome {
    Stopped,
    StoppedForced { survivors_killed: usize },
    NotManaged,
    NotFound,
    Timeout { state: String },
}

/// Résultat fermé d'une relance du même agent logique.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RelaunchOutcome {
    Started { agent_id: String, generation: u64 },
    AlreadyRunning,
    NotManaged,
    NotFound,
    NotRelaunchable { reason: String },
    Rejected { reason: SpawnRefusal },
    Timeout { state: String },
}

/// Résultat fermé du retrait d'un agent de la flotte visible.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DecommissionOutcome {
    Decommissioned,
    DecommissionedForced { survivors_killed: usize },
    AlreadyDecommissioned,
    NotManaged,
    NotFound,
    Timeout { state: String },
}

/// Résultat fermé de l'import explicite d'un ancien agent arrêté dans le
/// registre durable du cycle de vie.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AdoptStoppedOutcome {
    Adopted { generation: u64 },
    AlreadyManaged,
    NotStopped,
    NoManagedHistory,
    IncompleteHistory { reason: String },
}

/// Issue calculée d'une opération client idempotente. `OutcomeUnknown` est
/// informatif : il impose un `Lookup` ou le rejeu strict de la même enveloppe,
/// jamais une nouvelle émission avec une nouvelle clé.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum IdempotencyIssue {
    Accepted {
        expires_at: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        retained_reason: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        retained_detail: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        delivery_mode: Option<String>,
    },
    Rejected {
        category: String,
        reason: String,
        expires_at: i64,
    },
    OutcomeUnknown {
        expires_at: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        delivery_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        delivery_mode: Option<String>,
    },
    /// Destinataire purgé : le sort n'est PAS inconnu — la remise est orpheline.
    Orphaned {
        expires_at: i64,
        delivery_id: String,
        reason: String,
    },
    EnvelopeMismatch,
    IdempotencyExpired,
    InvalidIssuedAt,
}

impl IdempotencyIssue {
    pub fn accepted(expires_at: i64) -> Self {
        Self::Accepted {
            expires_at,
            retained_reason: None,
            retained_detail: None,
            delivery_mode: None,
        }
    }
}

/// Fenêtre d'historique demandée par une vue attach.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value")]
pub enum AttachWindow {
    Today,
    Seq(u64),
    Date(String),
    /// Les `n` dernières séquences présentes dans le journal (tous fichiers).
    /// Résolue en `Seq(from)` inclusif au moment de l'abonnement.
    Tail(u64),
}

/// Refus explicitement typés du plan de contrôle attach.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttachRefusal {
    AgentUnknown,
    AgentStopped,
    /// Le pilote n'a pas attesté de journal append-only disponible. La
    /// compatibilité attach dépend de ce fait, jamais du protocole du pilote.
    JournalUnavailable,
    /// Variante historique conservée pour les pairs plus anciens. Les
    /// nouveaux refus attach doivent employer `JournalUnavailable`.
    AgentNotAcp,
    WrapperUnavailable,
    CommandQueueSaturated,
    InvalidDate,
    FutureDate,
    DateOutsideRetention,
    ReplyNotAllowed,
    MessageOutsideAttachRole,
}

/// Taille maximale d'un fragment d'événement sur le fil attach.
pub const MAX_ATTACH_SERIALIZED_FRAME_BYTES: usize = 256 * 1024;
/// Borne de charge utile avant encodage base64. Le worker vérifie ensuite la
/// taille JSON réelle afin que la frame filaire reste sous la borne ci-dessus.
pub const MAX_ATTACH_FRAGMENT_BYTES: usize = 190 * 1024;

mod base64_bytes {
    use serde::{Deserialize, Deserializer, Serializer};

    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

    pub fn serialize<S>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut encoded = String::with_capacity(bytes.len().div_ceil(3) * 4);
        for chunk in bytes.chunks(3) {
            let value = (u32::from(chunk[0]) << 16)
                | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
                | u32::from(*chunk.get(2).unwrap_or(&0));
            encoded.push(TABLE[((value >> 18) & 0x3f) as usize] as char);
            encoded.push(TABLE[((value >> 12) & 0x3f) as usize] as char);
            encoded.push(if chunk.len() > 1 {
                TABLE[((value >> 6) & 0x3f) as usize] as char
            } else {
                '='
            });
            encoded.push(if chunk.len() > 2 {
                TABLE[(value & 0x3f) as usize] as char
            } else {
                '='
            });
        }
        serializer.serialize_str(&encoded)
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Vec<u8>, D::Error>
    where
        D: Deserializer<'de>,
    {
        let encoded = String::deserialize(deserializer)?;
        if encoded.len() % 4 != 0 {
            return Err(serde::de::Error::custom("base64 incomplet"));
        }
        let mut bytes = Vec::with_capacity(encoded.len() / 4 * 3);
        for block in encoded.as_bytes().chunks(4) {
            let value = block
                .iter()
                .enumerate()
                .try_fold(0_u32, |value, (index, byte)| {
                    let bits = match byte {
                        b'A'..=b'Z' => byte - b'A',
                        b'a'..=b'z' => byte - b'a' + 26,
                        b'0'..=b'9' => byte - b'0' + 52,
                        b'+' => 62,
                        b'/' => 63,
                        b'=' if index >= 2 => 0,
                        _ => return Err(serde::de::Error::custom("base64 invalide")),
                    };
                    Ok((value << 6) | u32::from(bits))
                })?;
            bytes.push((value >> 16) as u8);
            if block[2] != b'=' {
                bytes.push((value >> 8) as u8);
            }
            if block[3] != b'=' {
                bytes.push(value as u8);
            }
        }
        Ok(bytes)
    }
}

/// Portée d'un conseiller : les agents de son projet, ou tous.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AdvisorScope {
    Project,
    All,
}

/// Choix local à un ordre, distinct de la posture globale du référent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpawnPosture {
    Discovery,
    Development,
}

/// Contexte voulu pour l'enfant ; absent = consignes et mémoire habituelles.
/// `Neutral` : le modèle ne reçoit que la consigne de la mission, sans outil.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MissionContext {
    Neutral,
}

/// Contexte de propriété transmis avec une création d'équipier. Bridget le
/// persiste comme un fait runtime sans en déduire de transition métier.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SpawnOwnership {
    pub parent_instance_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_execution_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub objective_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<ProjectReference>,
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_children: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_depth: Option<usize>,
}

/// Stratégie optionnelle ; l'absence conserve le partage et les octets153.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "strategy", rename_all = "snake_case", deny_unknown_fields)]
pub enum WorkspaceRequest {
    Shared {},
    /// Lecteur C19 en préparation. Non négocié et non admissible tant que
    /// le parcours complet et son retour compatible ne sont pas qualifiés.
    CommitView {},
    Worktree {
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        base_ref: Option<String>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        branch: Option<String>,
    },
}

/// Identifiant JSON-RPC Codex : le nombre reste distinct de la chaîne.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ChildProviderRequestId {
    String(String),
    Number(i64),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChildRequestKind {
    ApprovalCommand,
    ApprovalFile,
    ElicitationForm,
    UserInput,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChildRequestDecision {
    Accept,
    Decline,
    Cancel,
}

/// Le daemon calcule ce verdict ; une demande de l'enfant ne le porte pas.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChildRequestVerdict {
    Parent,
    Human,
    Forbidden,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChildRequestClosedState {
    ClosedBeforeApply,
    AlreadyApplied,
}

/// Détails normalisés, à vérifier et borner par les gardes155, pas des droits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChildProviderRequest {
    pub version: u16,
    pub provider_session: String,
    pub turn_id: String,
    pub provider_request_id: ChildProviderRequestId,
    pub kind: ChildRequestKind,
    pub details: serde_json::Value,
    pub offered: Vec<ChildRequestDecision>,
    pub question_ids: Vec<String>,
    pub truncated: bool,
}

/// Réponse liée au request_id du daemon et au callback exact du fournisseur.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChildRequestAnswer {
    pub request_id: String,
    pub provider_session: String,
    pub turn_id: String,
    pub provider_request_id: ChildProviderRequestId,
    pub decision: ChildRequestDecision,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_optional"
    )]
    pub answer: Option<serde_json::Value>,
    pub outcome: String,
}

/// Candidat explicite de remplacement à l'admission ; ne porte aucun droit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FallbackTarget {
    pub agent_type: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

pub fn validate_session_resume(source: Option<&str>) -> Result<(), &'static str> {
    if source.is_some_and(|id| uuid::Uuid::parse_str(id).is_err()) {
        return Err("resume_task_unavailable");
    }
    Ok(())
}

/// Aucun champ d'identité parent n'est accepté dans une demande de mission.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum NativeDelegationRequest {
    Catalogue,
    /// Inventaire public168 ; le daemon applique sa garde locale dédiée.
    RoutingCatalogueV1 {},
    ProviderCatalogueV1 {
        refresh: bool,
        machine_id: Option<String>,
    },
    Specialists {
        request: crate::specialists::SpecialistRequest,
    },
    /// Copie d'un blob omis dans la vue privée de sa tâche active.
    ReadCommitFile {
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        task_id: Option<String>,
        path: String,
    },
    /// Lecture interne du plafond MCP de l'identité authentifiée ; aucun outil.
    CallerScope {},
    /// Admission configurée, séparée du parcours explicite pour que ses
    /// contraintes facultatives ne deviennent jamais des valeurs par défaut.
    AutoDelegate(AutoDelegateV1),
    /// Admission versionnée168, jamais convertie silencieusement depuis v1.
    AutoDelegateV2(AutoDelegateV2),
    Delegate {
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        machine_id: Option<String>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        project_id: Option<String>,
        request_id: String,
        agent_type: String,
        model: String,
        #[serde(default)]
        effort: Option<String>,
        task: String,
        cwd: String,
        #[serde(default)]
        posture: Option<SpawnPosture>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        context: Option<MissionContext>,
        /// Délai de réponse de la mission en secondes ; absent = 3600 (session 150).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reply_timeout: Option<u64>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        workspace: Option<WorkspaceRequest>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        resume_task_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        keep_alive_secs: Option<u64>,
        // Un null explicite reste présent pour le refus métier ; l'absence
        // conserve les octets des requêtes antérieures.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        brief: Option<serde_json::Value>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        child_requests: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        fallback: Vec<FallbackTarget>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        resume_on_limit: Option<bool>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        quota_fallback_authorized: Option<bool>,
    },
    Respond {
        task_id: String,
        request_id: String,
        decision: ChildRequestDecision,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        answer: Option<serde_json::Value>,
    },
    RepairWorkspace {
        task_id: String,
        repair: WorkspaceRepairRequestV1,
    },
    Continue {
        /// Preuve privée du défaut historique du Bureau, liée au départ de ce fil.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        desktop_default_request: Option<String>,
        task_id: String,
        request_id: String,
        task: String,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        brief: Option<serde_json::Value>,
    },
    Status {
        task_id: String,
    },
    /// Lecture bornée du journal conservé d'une mission déléguée (y compris après arrêt),
    /// réservée au propriétaire attesté (`can_own_task`).
    TaskJournal {
        /// `task_id` ou identifiant enfant (`child`) ; résolu par le daemon.
        target: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from_seq: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tail: Option<u32>,
    },
    Cancel {
        task_id: String,
    },
    /// Libère seulement la garde du résultat observé, sans pouvoir annuler un tour.
    ReleaseIdle {
        task_id: String,
        round: u32,
        idle_deadline_at: i64,
    },
    CancelAdmission {
        request_id: String,
    },
    Wait {
        task_ids: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        wait_timeout: Option<u64>,
    },
    Ack {
        task_ids: Vec<String>,
        /// Note facultative du parent sur le travail rendu : bon, moyen ou mauvais.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        quality: Option<String>,
        /// Raison courte de la note (au plus 280 octets), seulement avec quality.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        quality_reason: Option<String>,
    },
    /// Mandat de projet pour un client de commande, distinct du droit historique.
    /// Une ancienne implémentation doit refuser cette trame entière.
    OperatorGrant {
        agent_id: String,
        host: String,
        cwd: String,
        posture: SpawnPosture,
    },
    /// Rôle de conseiller, réservé à une personne. Sans agent : lire la liste.
    /// Un agent sans portée perd le rôle. Jamais exposé comme outil d'agent.
    Advisor {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scope: Option<AdvisorScope>,
    },
    /// Accès complet donné une fois par une personne à tous les projets que
    /// Bridget Desktop ouvre sur un poste, présents et à venir. Réservé au
    /// contrôle humain ; une ancienne implémentation refuse cette trame entière.
    OperatorAccess {
        host: String,
        full: bool,
        /// Clé écrite par la commande sur ce poste, que son worker doit retrouver.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        proof: Option<IdentityCredential>,
    },
    /// Réservé au contrôle humain local ; jamais exposé comme outil d'agent.
    Grant {
        agent_id: String,
        cwd: String,
        posture: SpawnPosture,
        #[serde(default)]
        revoke: bool,
    },
    /// Soumission d'un graphe orienté acyclique (DAG) de missions avec dépendances
    /// (`A -> B + C -> D`) exécuté de façon autonome par le daemon sans ronde de garde.
    DelegateGraph(DelegateGraphRequest),
    /// Lecture durable de l'état d'un graphe de missions appartenant au parent.
    GraphStatus {
        graph_id: String,
    },
    /// Annulation d'un graphe de missions appartenant au parent (étapes actives + en attente).
    GraphCancel {
        graph_id: String,
    },
    /// Lecture des métriques de convergence (brutes + agrégats journaliers/mensuels + par build).
    GraphMetrics {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        window_days: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        compare: Option<(String, String)>,
    },
    /// Lecture ou mise à jour de la politique de rétention/rollup Time-Machine des métriques.
    GraphMetricsPolicy {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        update: Option<ConvergenceMetricsPolicyUpdate>,
        #[serde(default)]
        run_now: bool,
    },
    /// Lecture consolidée (humain local uniquement) des graphes et tâches unitaires pour `bridget ui` (Spec 319).
    ActivityList {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        state: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        engine: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        query: Option<String>,
        #[serde(default)]
        multi_only: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
        #[serde(default)]
        watermark_only: bool,
    },
    /// Lecture détaillée (humain local uniquement) d'un graphe ou d'une tâche pour `bridget ui` (Spec 319).
    ActivityDetail {
        kind: String,
        id: String,
    },
    /// Annulation humaine locale d'un graphe actif depuis `bridget ui` (Spec 319).
    ActivityGraphCancel {
        graph_id: String,
    },
    /// Pilotage humain local du pont Kairn (etat, liaison 0600, test, deliaison ; Spec 324 Lot 4).
    KairnBridge(KairnBridgeAction),
}

/// Operation de pilotage du pont Kairn (jeton masque en Debug).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum KairnBridgeAction {
    Status,
    Save {
        base_url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        token: Option<String>,
    },
    Test {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        base_url: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        token: Option<String>,
    },
    Unlink,
}

impl std::fmt::Debug for KairnBridgeAction {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Status => f.write_str("KairnBridgeAction::Status"),
            Self::Save { base_url, token } => f
                .debug_struct("KairnBridgeAction::Save")
                .field("base_url", base_url)
                .field("token", &token.as_ref().map(|_| "[REDACTED]"))
                .finish(),
            Self::Test { base_url, token } => f
                .debug_struct("KairnBridgeAction::Test")
                .field("base_url", base_url)
                .field("token", &token.as_ref().map(|_| "[REDACTED]"))
                .finish(),
            Self::Unlink => f.write_str("KairnBridgeAction::Unlink"),
        }
    }
}

/// Politique paramétrable de rétention et d'auto-agrégation multi-paliers façon Time Machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConvergenceMetricsPolicy {
    pub raw_retention_days: u32,
    pub daily_retention_days: u32,
    pub monthly_retention_months: u32,
    pub graph_retention_days: u32,
    pub max_raw_rows: u32,
    pub updated_at: i64,
}

impl Default for ConvergenceMetricsPolicy {
    fn default() -> Self {
        Self {
            raw_retention_days: 30,
            daily_retention_days: 180,
            monthly_retention_months: 24,
            graph_retention_days: 30,
            max_raw_rows: 10_000,
            updated_at: 0,
        }
    }
}

/// Mise à jour partielle de la politique de rétention Time-Machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct ConvergenceMetricsPolicyUpdate {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_retention_days: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daily_retention_days: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub monthly_retention_months: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graph_retention_days: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_raw_rows: Option<u32>,
}

/// Politique de gestion d'échec dans un graphe de missions Bridget.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum GraphFailurePolicy {
    /// Marque les étapes dépendantes transitives en `skipped_dependency_failed` et laisse
    /// les branches indépendantes encore en cours se terminer.
    #[default]
    StopDependents,
    /// Annule immédiatement les autres étapes en cours et toutes les étapes en attente.
    CancelGraph,
}

/// Politique de réveil du parent pour un graphe de missions Bridget.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum GraphNotifyPolicy {
    /// Réveille le parent une seule fois en fin de graphe (ou sur échec terminal) avec
    /// le bilan consolidé de toutes les étapes. Supprime les avis intermédiaires.
    #[default]
    OnGraphDoneOrFailure,
    /// Conserve aussi les avis individuels de chaque étape au fil de l'eau.
    EachStep,
}

/// Bornes d'une boucle de convergence bornée (`produce <-> verify`) dans un DAG Bridget.
pub const MIN_CONVERGENCE_ITERATIONS: u8 = 2;
pub const DEFAULT_CONVERGENCE_ITERATIONS: u8 = 3;
pub const MAX_CONVERGENCE_ITERATIONS: u8 = 5;
pub const MAX_TOTAL_CONVERGENCE_ITERATIONS: u8 = 8;
pub const MIN_ESCALATION_EXTRA_ITERATIONS: u8 = 1;
pub const DEFAULT_ESCALATION_EXTRA_ITERATIONS: u8 = 2;
pub const MAX_ESCALATION_EXTRA_ITERATIONS: u8 = 3;
pub const MIN_GATE_TIMEOUT_SECS: u64 = 5;
pub const DEFAULT_GATE_TIMEOUT_SECS: u64 = 120;
pub const MAX_GATE_TIMEOUT_SECS: u64 = 300;
pub const MAX_GATE_ARGV: usize = 32;
pub const MAX_GATE_ARG_BYTES: usize = 1024;
pub const MAX_GATE_OUTPUT_BYTES: usize = 8192;

fn default_convergence_max_iterations() -> u8 {
    DEFAULT_CONVERGENCE_ITERATIONS
}

fn default_gate_timeout_secs() -> u64 {
    DEFAULT_GATE_TIMEOUT_SECS
}

pub const DEFAULT_ESCALATION_CANDIDATES: u8 = 1;
pub const MAX_ESCALATION_CANDIDATES: u8 = 3;
pub const MAX_ESCALATION_CANDIDATES_WITHOUT_GATE: u8 = 2;
pub const MIN_GRAPH_MAP_ITEMS: usize = 2;
pub const MAX_GRAPH_MAP_ITEMS: usize = 1_000;
pub const DEFAULT_GRAPH_MAP_CONCURRENCY: u8 = 2;
pub const MAX_GRAPH_MAP_CONCURRENCY: u8 = 64;
pub const MAX_GRAPH_MAP_ITEM_BYTES: usize = 65_536;

fn default_escalation_extra_iterations() -> u8 {
    DEFAULT_ESCALATION_EXTRA_ITERATIONS
}

fn default_escalation_candidates() -> u8 {
    DEFAULT_ESCALATION_CANDIDATES
}

fn default_map_max_concurrency() -> u8 {
    DEFAULT_GRAPH_MAP_CONCURRENCY
}

/// Spécification d'une étape Map-Reduce bornée sur pool de workers chauds (Spec 317).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GraphMapSpec {
    /// Liste bornée d'éléments indépendants (`2..=16`, chacun 1..=512 octets).
    pub items: Vec<String>,
    /// Parallélisme maximal du pool de workers (`1..=4`, défaut `2`).
    #[serde(default = "default_map_max_concurrency")]
    pub max_concurrency: u8,
    /// Réutilise les sessions workers chaudes (`keep_alive` + `Continue`) pour maximiser le cache KV.
    #[serde(default = "default_true")]
    pub reuse_workers: bool,
    /// Si vrai, saute les items restants dès le premier échec ; si faux (défaut), termine tous les items.
    #[serde(default)]
    pub fail_fast: bool,
}

/// Porte déterministe exécutée à 0 token dans le worktree attesté du producteur
/// avant tout appel au vérificateur LLM (argv strict sans shell).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GraphDeterministicGate {
    pub argv: Vec<String>,
    #[serde(default = "default_gate_timeout_secs")]
    pub timeout_secs: u64,
}

/// Escalade de modèle/moteur/effort intra-étape (palier 1 -> palier 2 borné)
/// lorsque le palier initial stagne, oscille ou atteint son plafond.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GraphConvergenceEscalation {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default = "default_escalation_extra_iterations")]
    pub extra_iterations: u8,
    #[serde(default = "default_true")]
    pub on_stagnation: bool,
    #[serde(default = "default_true")]
    pub on_max_iterations: bool,
    /// Nombre de candidats parallèles `Best-of-N` lors de l'escalade (`1..=3`, défaut `1` ; plafonné à `2` sans `gate`).
    #[serde(default = "default_escalation_candidates")]
    pub candidates: u8,
}

/// Classe de capacite vivante d'un modele (`S`, `A`, `B`, `C`, Spec 326).
/// Ordre stable des variantes : `S < A < B < C` (de la classe la plus forte a la plus legere)
/// afin que `BTreeMap<CapabilityClass, _>` serialise dans l'ordre naturel `S, A, B, C`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum CapabilityClass {
    /// Classe S : frontiere complexe, architecture, 3D exigeante, arbitrage final.
    S,
    /// Classe A : polyvalente quotidienne (defaut prudent pour tout nouveau modele non classe).
    A,
    /// Classe B : abondante / parallele / pre-verification rapide.
    B,
    /// Classe C : ultra-rapide et economique (tri, micro-taches).
    C,
}

impl CapabilityClass {
    pub const ALL: [Self; 4] = [Self::S, Self::A, Self::B, Self::C];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::S => "S",
            Self::A => "A",
            Self::B => "B",
            Self::C => "C",
        }
    }

    pub fn default_effort(self) -> &'static str {
        match self {
            Self::S => "high",
            Self::A => "medium",
            Self::B | Self::C => "low",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "s" | "frontier" | "tier1" | "tier_1" | "1" | "elite" | "élite" => Some(Self::S),
            "a" | "standard" | "tier2" | "tier_2" | "2" | "courant" => Some(Self::A),
            "b" | "light" | "tier3" | "tier_3" | "3" | "eco" | "éco" | "batch" => Some(Self::B),
            "c" | "micro" | "tier4" | "tier_4" | "4" => Some(Self::C),
            _ => None,
        }
    }

    pub fn to_legacy_graph_tier(self) -> GraphModelTier {
        match self {
            Self::S => GraphModelTier::Frontier,
            Self::A => GraphModelTier::Standard,
            Self::B | Self::C => GraphModelTier::Light,
        }
    }
}

impl Serialize for CapabilityClass {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for CapabilityClass {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::parse(&raw).ok_or_else(|| {
            serde::de::Error::custom(format!(
                "classe de modele invalide '{raw}' (attendu : S, A, B, C ou alias frontier/standard/light)"
            ))
        })
    }
}

/// Politique configurable sur epuisement de forfait avant depart (Spec 326).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum QuotaExhaustionPolicy {
    /// Interdit tout changement de modele (seul un autre compte du meme modele exact est permis).
    Forbid,
    /// Ne met pas en pause et ne bascule pas : renvoie les alternatives saines de meme classe.
    #[default]
    Propose,
    /// Bascule avant depart dans la meme classe et signale le modele execute dans le resultat.
    SwitchAndReport,
    /// Bascule avant depart dans la meme classe sans alerte.
    SwitchSilent,
}

impl QuotaExhaustionPolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Forbid => "forbid",
            Self::Propose => "propose",
            Self::SwitchAndReport => "switch_and_report",
            Self::SwitchSilent => "switch_silent",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "forbid" => Some(Self::Forbid),
            "propose" => Some(Self::Propose),
            "switch_and_report" => Some(Self::SwitchAndReport),
            "switch_silent" => Some(Self::SwitchSilent),
            _ => None,
        }
    }
}

/// Epinglage explicite et motive d'un modele, moteur ou serveur (Spec 326).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DelegationPin {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    pub reason: String,
    #[serde(default)]
    pub strict: bool,
}

impl DelegationPin {
    pub fn validate(&self) -> Result<(), &'static str> {
        let trimmed = self.reason.trim();
        if trimmed.is_empty() || trimmed.len() > 240 || self.reason.chars().any(char::is_control) {
            return Err("pin.reason requis (1..=240 caracteres sans caractere de controle)");
        }
        let has_axis = self.model.as_deref().is_some_and(|s| !s.trim().is_empty())
            || self.engine.as_deref().is_some_and(|s| !s.trim().is_empty())
            || self
                .machine_id
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty());
        if !has_axis {
            return Err("pin exige au moins un axe non vide parmi model, engine ou machine_id");
        }
        for val in [&self.model, &self.engine, &self.machine_id]
            .into_iter()
            .flatten()
        {
            if val.trim().is_empty() || val.len() > 256 || val.chars().any(char::is_control) {
                return Err("pin contient une valeur vide ou invalide (> 256 car. ou controle)");
            }
        }
        Ok(())
    }
}

fn default_pre_verify_tier() -> CapabilityClass {
    CapabilityClass::B
}

fn default_pre_verify_timeout_secs() -> u64 {
    180
}

/// Pre-verificateur rapide optionnel (par defaut Classe B, <= 180 s) avant le verificateur principal (Spec 326).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GraphPreVerifySpec {
    #[serde(default = "default_pre_verify_tier")]
    pub tier: CapabilityClass,
    #[serde(default = "default_pre_verify_timeout_secs")]
    pub reply_timeout_secs: u64,
    #[serde(default = "default_true")]
    pub different_provider: bool,
}

fn default_land_target_branch() -> String {
    "main".into()
}

/// Politique d'atterrissage Git securise hors checkout actif apres validation du graphe (Spec 326).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GraphLandPolicy {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_land_target_branch")]
    pub target_branch: String,
    #[serde(default = "default_true")]
    pub run_gate_on_batch: bool,
}

fn is_false(v: &bool) -> bool {
    !*v
}

/// Boucle de convergence bornée encapsulée dans une étape d'un DAG (`produce <-> [gate] <-> verify`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GraphConvergenceLoop {
    /// Délégation du vérificateur indépendant exécuté après chaque itération du producteur.
    pub verify: AutoDelegateV2,
    /// Porte déterministe optionnelle (0 token) exécutée avant le vérificateur LLM.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate: Option<GraphDeterministicGate>,
    /// Pré-vérificateur rapide optionnel (Classe B) exécuté avant `verify` (Spec 326).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_verify: Option<GraphPreVerifySpec>,
    /// Escalade optionnelle vers un palier supérieur (modèle/moteur/effort) sur blocage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escalation: Option<GraphConvergenceEscalation>,
    /// Demande au routeur de privilégier un fournisseur différent du producteur pour `verify`.
    #[serde(default)]
    pub different_provider: bool,
    /// Plafond strict d'itérations du palier initial (`2..=5`, défaut `3`).
    #[serde(default = "default_convergence_max_iterations")]
    pub max_iterations: u8,
    /// Arrêt anticipé (ou escalade) dès que stagnation ou oscillation `A->B->A` est détectée.
    #[serde(default = "default_true")]
    pub stop_on_stagnation: bool,
}

/// Condition de déclenchement d'une étape aval dans un DAG Bridget (branches de repli).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum GraphStepCondition {
    /// Toutes les dépendances doivent être `completed` (comportement par défaut).
    #[default]
    AllSucceeded,
    /// Au moins une dépendance terminale a échoué (hors annulation humaine).
    AnyFailed,
    /// Au moins une dépendance terminale a fini avec un motif présent dans `when_outcomes`.
    OnOutcome,
}

pub const MAX_GRAPH_BUDGET_ROUNDS: u32 = 4_096;
pub const MAX_GRAPH_BUDGET_FRONTIER_ROUNDS: u32 = 2_048;
pub const MIN_GRAPH_BUDGET_DURATION_SECS: u64 = 30;
/// Limite de représentation exacte commune aux clients JSON et au moteur.
/// Elle ne fixe aucune échéance lorsque le champ est absent.
pub const MAX_EXACT_DURATION_SECS: u64 = (1_u64 << 53) - 1;
pub const MAX_GRAPH_BUDGET_DURATION_SECS: u64 = MAX_EXACT_DURATION_SECS;

/// Budget dur optionnel appliqué globalement à un graphe Bridget (Spec 316).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GraphBudget {
    /// Plafond total d'admissions et de reprises sur tout le graphe (`1..=128`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_total_rounds: Option<u32>,
    /// Plafond d'admissions/reprises de palier frontière ou escaladé (`0..=64`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_frontier_rounds: Option<u32>,
    /// Durée murale maximale du graphe en secondes depuis sa création (`30..=86400`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_duration_secs: Option<u64>,
}

/// Palier de coût/capacité demandé sur une étape de graphe (Spec 316).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GraphModelTier {
    /// Modèle rapide et économe (exploration, lint, tests mécaniques, repli léger).
    Light,
    /// Modèle équilibré par défaut.
    Standard,
    /// Modèle frontière réservé aux tâches complexes et architectures.
    Frontier,
}

impl GraphModelTier {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Light => "light",
            Self::Standard => "standard",
            Self::Frontier => "frontier",
        }
    }

    pub fn to_capability_class(self) -> CapabilityClass {
        match self {
            Self::Frontier => CapabilityClass::S,
            Self::Standard => CapabilityClass::A,
            Self::Light => CapabilityClass::B,
        }
    }
}

/// Étape déclarée dans un graphe de missions Bridget (`bridget_delegate_graph`).
/// Reference Kairn optionnelle attachee a une delegation ou a un graphe (Spec 323).
/// Cle de jointure lecture/affichage sans couplage reseau obligatoire.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoadmapRef {
    pub project_id: String,
    pub item_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

impl RoadmapRef {
    pub fn validate(&self) -> Result<(), &'static str> {
        let valid_id = |s: &str, max: usize| {
            !s.is_empty()
                && s.len() <= max
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        };
        if !valid_id(&self.project_id, 64) {
            return Err("roadmap_ref.project_id invalide (1..=64 ASCII [A-Za-z0-9._-])");
        }
        if !valid_id(&self.item_id, 128) {
            return Err("roadmap_ref.item_id invalide (1..=128 ASCII [A-Za-z0-9._-])");
        }
        if let Some(url) = self.url.as_deref() {
            if url.is_empty() || url.len() > 512 || !url.bytes().all(|b| b > 0x20 && b != 0x7f) {
                return Err(
                    "roadmap_ref.url invalide (https:// ou http://127.0.0.1 requis, <= 512 car.)",
                );
            }
            let (is_https, after_scheme) = if let Some(rest) = url.strip_prefix("https://") {
                (true, rest)
            } else if let Some(rest) = url.strip_prefix("http://") {
                (false, rest)
            } else {
                return Err(
                    "roadmap_ref.url invalide (https:// ou http://127.0.0.1 requis, <= 512 car.)",
                );
            };
            let authority_end = after_scheme
                .find(['/', '?', '#'])
                .unwrap_or(after_scheme.len());
            let authority = &after_scheme[..authority_end];
            if authority.is_empty() || authority.contains('@') || authority.contains('\\') {
                return Err("roadmap_ref.url invalide (autorite interdite)");
            }
            if !is_https {
                let (host, port_ok) = match authority.split_once(':') {
                    Some((h, port)) => (
                        h,
                        !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()),
                    ),
                    None => (authority, true),
                };
                if !port_ok || !matches!(host, "127.0.0.1" | "localhost") {
                    return Err(
                        "roadmap_ref.url invalide (https:// ou http://127.0.0.1 requis, <= 512 car.)",
                    );
                }
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DelegateGraphStep {
    pub step_id: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub depends_on: Vec<String>,
    /// Étape amont (présente dans `depends_on`) dont le commit Git validé (`head_commit`)
    /// sert de base (`expected_base_commit` / `workspace.base_ref`) au worktree ou commit_view de cette étape.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_from_step: Option<String>,
    /// Condition de déclenchement sur les dépendances (`all_succeeded` par défaut).
    #[serde(default)]
    pub when: GraphStepCondition,
    /// Liste de motifs ciblés (requis uniquement quand `when == on_outcome`, excluant `cancelled`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub when_outcomes: Vec<String>,
    /// Si vrai (défaut), Bridget complète la consigne de cette étape par un bloc court
    /// factuel résumant les étapes préalables terminées (`task_id`, commit, fichiers, résumé).
    #[serde(default = "default_true")]
    pub pass_dependency_results: bool,
    /// Palier de coût souhaité (`light` | `standard` | `frontier`) ; n'écrase jamais un `model` explicite.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_tier: Option<GraphModelTier>,
    /// Classe de capacité souhaitée (`S` | `A` | `B` | `C`, Spec 326) ; prioritaire sur `model_tier`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tier: Option<CapabilityClass>,
    /// Épinglage explicite motivé pour cette étape (Spec 326).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin: Option<DelegationPin>,
    /// Motifs glob restreignant les chemins modifiables par cette étape parallèle (Spec 326).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub owned_paths: Vec<String>,
    /// Étapes amont (`depends_on`, incluant `map`) dont les commits sont fusionnés à 0 jeton (`git_join`, Spec 326).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub merge_from_steps: Vec<String>,
    /// Si vrai, l'étape exécute uniquement la fusion déterministe `git_join` (+ `gate`/`verify` éventuels) sans producteur LLM (Spec 326).
    #[serde(default, skip_serializing_if = "is_false")]
    pub git_join_only: bool,
    /// Clés du tableau noir du graphe injectées en lecture dans cette étape (max 16).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blackboard_reads: Vec<String>,
    /// Clés du tableau noir que cette étape est autorisée à publier (max 8).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blackboard_writes: Vec<String>,
    /// Surcharge optionnelle de reference Kairn pour cette etape precise (Spec 323).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roadmap_ref: Option<RoadmapRef>,
    pub delegation: AutoDelegateV2,
    /// Boucle de convergence bornée optionnelle (`produce <-> [gate] <-> verify`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub convergence: Option<GraphConvergenceLoop>,
    /// Traitement Map-Reduce borné sur pool de workers chauds (mutuellement exclusif avec `convergence`, Spec 317).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub map: Option<GraphMapSpec>,
}

fn default_true() -> bool {
    true
}

fn default_handoff_true() -> bool {
    true
}

fn default_handoff_states() -> Vec<String> {
    vec!["completed".into()]
}

/// Passation automatique en fin de graphe vers un spécialiste persistant résolu par `role_id`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GraphSpecialistHandoff {
    pub role_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default = "default_handoff_true")]
    pub include_blackboard: bool,
    #[serde(default = "default_handoff_true")]
    pub include_commits: bool,
    #[serde(default = "default_handoff_states")]
    pub on_states: Vec<String>,
}

/// Charge de l'opération native `bridget_delegate_graph`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DelegateGraphRequest {
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default)]
    pub on_failure: GraphFailurePolicy,
    #[serde(default)]
    pub notify_policy: GraphNotifyPolicy,
    /// Budget dur optionnel de protection des quotas sur l'ensemble du graphe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget: Option<GraphBudget>,
    /// Passation automatique optionnelle vers un spécialiste persistant à la fin du graphe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_complete_handoff: Option<GraphSpecialistHandoff>,
    /// Reference Kairn optionnelle portee par ce graphe (Spec 323).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roadmap_ref: Option<RoadmapRef>,
    /// Politique optionnelle d'atterrissage Git securise hors checkout actif (Spec 326).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_approve_land: Option<GraphLandPolicy>,
    pub steps: Vec<DelegateGraphStep>,
}

/// Charge v1 de l'opération native `auto_delegate`. Elle reste séparée de
/// `NativeDelegationRequest::Delegate` : les defaults du parcours explicite
/// ne doivent jamais devenir des choix automatiques implicites.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AutoDelegateV1 {
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    pub task: String,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub posture: Option<SpawnPosture>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_timeout: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_alive_secs: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brief: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_requests: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub urgent: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deliverable: Option<String>,
}

/// Nature déclarée du travail168. Le brief HandoffV1 demeure volontairement
/// hors de cette décision : aucune déduction par mot-clé n'est permise.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AutoDelegateWorkload {
    #[default]
    General,
    Compilation,
}

/// Charge additive168. Les axes restent indépendants : `None` signifie que
/// l'axe est automatique, pas une valeur inventée par le daemon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AutoDelegateV2 {
    /// Portée du réglage personnel, contrôlée par le maître, sans octroi de droits.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_optional"
    )]
    pub desktop_work: Option<DesktopLimitTarget>,
    pub request_id: String,
    /// Accord humain explicite déjà reçu pour cette mission seulement.
    /// Aucun droit de fichier, compte nouveau ou budget supplémentaire.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_optional"
    )]
    pub quota_fallback_authorized: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_on_limit: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_optional"
    )]
    pub service_tier: Option<String>,
    #[serde(default)]
    pub workload: AutoDelegateWorkload,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_base_commit: Option<String>,
    pub task: String,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub posture: Option<SpawnPosture>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<MissionContext>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_timeout: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceRequest>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_optional"
    )]
    pub resume_task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_alive_secs: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brief: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_requests: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub urgent: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deliverable: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roadmap_ref: Option<RoadmapRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tier: Option<CapabilityClass>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin: Option<DelegationPin>,
}

/// Projection publique en lecture seule du catalogue168. Les champs privés
/// d'environnement, d'authentification et de définition sont absents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoutingCatalogueV1 {
    pub version: u16,
    pub observed_at: i64,
    pub options: Vec<RoutingCatalogueOptionV1>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoutingCatalogueOptionV1 {
    pub machine_id: String,
    pub engine: String,
    pub connection_id: String,
    pub model: String,
    pub supported_efforts: Vec<String>,
    pub default_effort: Option<String>,
    pub provenance: String,
    pub observed_at: Option<i64>,
    pub entitlement: RoutingEntitlement,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoutingEntitlement {
    Unknown,
}

/// Événement cursé de la descendance d'un wrapper. Le parent est déduit de la
/// connexion qui interroge et n'est donc jamais choisi par son pair.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentLinkEventFrame {
    pub cursor: u64,
    pub event_id: String,
    pub link_id: String,
    pub child_instance_id: String,
    pub state: String,
    pub observed_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<ProjectReference>,
}

/// Catégorie fermée d'un fait runtime d'enfant destiné à son coordinateur.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelegatedRuntimeEventKind {
    Warning,
    Failed,
}

impl DelegatedRuntimeEventKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Warning => "warning",
            Self::Failed => "failed",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "warning" => Some(Self::Warning),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

/// Projection durable, redacted et cursée d'un incident runtime délégué.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DelegatedRuntimeEventFrame {
    pub cursor: u64,
    pub event_id: String,
    pub link_id: String,
    pub child_instance_id: String,
    pub child_execution_id: String,
    pub kind: DelegatedRuntimeEventKind,
    pub code: String,
    pub reference: String,
    pub observed_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<ProjectReference>,
}

pub const ARTIFACT_READ_VERSION: u8 = 1;
pub const MAX_ARTIFACT_READ_BYTES: u32 = 16 * 1024;
pub const MAX_ARTIFACT_REF_BYTES: usize = 256;

/// Lecture de contenu seulement : aucune identité ni aucun chemin n'est accepté.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ArtifactReadRequest {
    pub version: u8,
    pub artifact_ref: String,
    pub version_ref: String,
    pub kind: ArtifactReadKind,
    pub offset: u64,
    pub limit: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ArtifactReadKind {
    Manifest,
    Blob { digest: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum ArtifactReadOutcome {
    Chunk {
        bytes: Vec<u8>,
        total_len: u64,
        /// SHA-256 du contenu entier, jamais du seul fragment.
        digest: String,
        offset: u64,
        next_offset: Option<u64>,
    },
    Rejected {
        reason: ArtifactReadRefusal,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactReadRefusal {
    UnsupportedVersion,
    InvalidRequest,
    IdentityUnavailable,
    ScopeUnavailable,
    NotFound,
    BlobNotLinked,
    OffsetOutOfRange,
    CorruptContent,
    ContentUnavailable,
    StorageUnavailable,
}

/// Preuve privée de rattachement. La sérialisation transporte le secret,
/// mais aucune projection Debug (y compris des trames) ne le révèle.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct IdentityCredential(String);

impl IdentityCredential {
    pub fn new(value: String) -> Self {
        Self(value)
    }
    pub fn expose_for_attestation(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for IdentityCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("IdentityCredential([REDACTED])")
    }
}

/// Administration des appareils par un client humain local négocié.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum MobileAdministrationRequest {
    Status,
    Configure {
        public_url: String,
        listen_addr: String,
    },
    ConfigureNotifications {
        account: IdentityCredential,
    },
    Pair {
        scope: serde_json::Value,
    },
    Devices,
    Revoke {
        device_id: String,
    },
    Updates {
        request: UpdateRequest,
    },
    GrantUpdates {
        device_id: String,
    },
}

/// Contrat humain de maintenance : ni URL, ni chemin, ni commande reçue du téléphone.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum UpdateRequest {
    Status,
    Check,
    Install {
        version: String,
    },
    Configure {
        automatic: bool,
    },
    SetHostMode {
        host: String,
        mode: String,
    },
    Prepare {
        token: String,
    },
    PrepareProtected {
        token: String,
    },
    Finish {
        token: String,
    },
    Report {
        host: String,
        installed: String,
        available: Option<String>,
        stage: UpdateStage,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_compatibility: Option<serde_json::Value>,
    },
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateStage {
    ClientUpdateRequired,
    ClientCheckUnavailable,
    UpToDate,
    Available,
    Downloading,
    Ready,
    WaitingIdle,
    Installing,
    Active,
    RolledBack,
    Error,
    Disabled,
}

/// Le secret du QR reste un IdentityCredential pour être masqué dans Debug.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum MobileAdministrationResult {
    Configuration {
        configured: bool,
        public_url: Option<String>,
        listen_addr: Option<String>,
    },
    Pairing {
        pairing_id: String,
        credential: IdentityCredential,
        expires_at: i64,
        public_url: String,
    },
    Devices {
        items: Vec<serde_json::Value>,
    },
    Revoked {
        device_id: String,
        found: bool,
    },
    NotificationsConfigured {
        configured: bool,
    },
    Updates {
        value: serde_json::Value,
    },
    Error {
        code: String,
    },
}

/// Opérations mobiles fermées ; le daemon recontrôle la portée avant tout effet natif.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MobileOperationRequest {
    pub credential: IdentityCredential,
    pub operation: MobileOperation,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum MobileOperation {
    AgentTracking {
        request: crate::agent_tracking::AgentTrackingRequest,
    },
    Specialists {
        request: crate::specialists::SpecialistRequest,
    },
    UpdatesStatus,
    UpdatesCheck,
    UpdatesInstall {
        version: String,
    },
    UpdatesConfigure {
        automatic: bool,
    },
    UserInputs {
        after: Option<String>,
        limit: u32,
    },
    UserInputShow {
        request_id: String,
    },
    UserInputRespond {
        device_id: String,
        command_id: String,
        request_id: String,
        revision: String,
        answers: serde_json::Value,
    },
    UserInputReceipt {
        device_id: String,
        command_id: String,
        request_id: String,
    },
    Questions {
        after: Option<String>,
        limit: u32,
    },
    QuestionShow {
        item_id: String,
    },
    QuestionRespond {
        device_id: String,
        command_id: String,
        item_id: String,
        choice: String,
    },
    QuestionReceipt {
        device_id: String,
        command_id: String,
        item_id: String,
        choice: String,
    },
    TaskList {
        agent_id: String,
        after: Option<String>,
        limit: u32,
    },
    TaskShow {
        task_id: String,
        offset: u32,
    },
    TaskCancel {
        device_id: String,
        command_id: String,
        task_id: String,
    },
    TaskCancelReceipt {
        device_id: String,
        command_id: String,
        task_id: String,
    },
    ArtifactList {
        agent_id: String,
        after: Option<String>,
        limit: u16,
    },
    ArtifactRead {
        agent_id: String,
        artifact_ref: String,
        version_ref: String,
        offset: u64,
        limit: u32,
    },
    ArtifactUpload {
        upload: MobileFileUpload,
    },
    ArtifactLookup {
        command_id: String,
    },
    AgentJournal {
        agent_id: String,
        after_seq: u64,
        limit: u32,
        #[serde(default)]
        tail: bool,
    },
    Federation {
        after: Option<String>,
        limit: u16,
    },
    Message {
        device_id: String,
        command_id: String,
        issued_at: i64,
        agent_id: String,
        body: String,
        #[serde(default)]
        guide_now: bool,
    },
    MessageQueue {
        agent_id: String,
    },
    MessageQueueChange {
        agent_id: String,
        command_id: String,
        request_id: String,
        change: String,
        expected_body: String,
        body: Option<String>,
    },
    Lookup {
        command_id: String,
    },
}

/// Enveloppe de fichier bornée avant l'appel natif ; clé et empreinte conservées par le téléphone.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MobileFileUpload {
    pub device_id: String,
    pub command_id: String,
    pub agent_id: String,
    pub file_name: String,
    pub media_type: String,
    pub expected_digest: String,
    #[serde(with = "base64_bytes")]
    pub bytes: Vec<u8>,
}
impl std::fmt::Debug for MobileFileUpload {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MobileFileUpload")
            .field("command_id", &self.command_id)
            .field("byte_length", &self.bytes.len())
            .finish_non_exhaustive()
    }
}

/// Contrat technique distant162. Le framing JSONL existant reste la frontière
/// de lecture ; ses consommateurs appliquent cette borne plus basse au worker.
pub const REMOTE_WORKER_VERSION: u16 = 1;
pub const MAX_WORKER_FRAME_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_WORKER_RESULT_ENVELOPE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_WORKER_RESULT_BODY_BYTES: usize = 262_144;
// Budget de métadonnées et réservations, pas de RAM ni taille d'une réponse.
// 16 Mio plafonnaient un worker vide à sept résultats réservés. Le budget
// partagé reste borné et compte aussi l'historique, les vues et les orphelins.
pub const MAX_WORKER_STORE_BYTES: usize = 2 * 1024 * 1024 * 1024;
pub const MAX_WORKER_STORE_ENTRIES: usize = 16_384;
pub const WORKER_PREPARE_TTL_SECS: i64 = 30;
pub const WORKER_RELEASE_TTL_SECS: i64 = 5;
/// Fenêtre négociée172 : revalidation native et réservation après Ready.
pub const WORKER_RELEASE_LEASE_SECS: i64 = 60;
pub const WORKER_HEARTBEAT_SECS: u64 = 10;
pub const WORKER_STALE_SECS: i64 = 30;
pub const WORKER_RECEIPT_RETENTION_SECS: i64 = 7 * 24 * 60 * 60;
pub const WORKER_CANDIDATE_PROBE_VERSION: u16 = 1;
pub const MAX_CANDIDATE_PROBE_CANDIDATES: usize = 8;
pub const WORKER_CANDIDATE_PROBE_V2_VERSION: u16 = 2;
pub const MAX_CANDIDATE_PROBE_V2_CANDIDATES: usize = 512;
pub const MAX_AUTO_ADMISSION_REASON_BYTES: usize = 256;
const MAX_WORKER_ATOM_BYTES: usize = 256;
const MAX_WORKER_PATH_BYTES: usize = 4096;
const MAX_WORKER_JOURNAL_FRAGMENTS: usize = 200;
/// Type externe, nom du champ et LF ; ces deux enveloppes restent sous 64 octets.
const WORKER_FRAME_ENVELOPE_RESERVE: usize = 64;

/// Identifiant opaque, stable uniquement pendant une admission. La borne
/// empêche un pair ou un lecteur de projeter un identifiant de profil, chemin
/// ou fournisseur dans les interfaces de décision.
pub fn is_auto_candidate_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 3 && bytes[0] == b'c' && bytes[1] == b'0' && (b'1'..=b'8').contains(&bytes[2])
}

/// Identifiants opaques de l'admission168. Les ID163 restent traités par
/// `is_auto_candidate_id` afin que les deux contrats ne se mélangent pas.
pub fn is_routing_candidate_id(value: &str) -> bool {
    let Some(digits) = value.strip_prefix('c') else {
        return false;
    };
    digits.len() == 3
        && digits.bytes().all(|byte| byte.is_ascii_digit())
        && matches!(digits.parse::<u16>(), Ok(1..=512))
}

/// Texte affichable, facultatif au contrat : aucune raison ne doit devenir un
/// canal de données de configuration ou de secret.
pub fn is_auto_admission_reason(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_AUTO_ADMISSION_REASON_BYTES
        && !value.chars().any(bridget_core::is_disallowed_control)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkerRefusal {
    ResumeWorkspaceMissing,
    ResumeSessionMissing,
    UnsupportedVersion,
    InvalidEnvelope,
    CapabilityRequired,
    Unauthorized,
    StaleConnection,
    PlacementMismatch,
    CommandMismatch,
    DefinitionChanged,
    PermissionsChanged,
    PrepareExpired,
    ReleaseExpired,
    ResourceLimit,
    StoreUnavailable,
    DiskFull,
    FilesystemAccessDenied,
    WorkspacePrepareFailed,
    WorkspacePrepareIncomplete,
    WorkerUnavailable,
    ProbeExpired,
    JournalUnavailable,
    ResultConflict,
    ResultSlotExpired,
    UnknownExecution,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerIdentity {
    pub machine_id: String,
    pub worker_id: String,
    pub provisioning_revision: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerHello {
    pub version: u16,
    pub identity: WorkerIdentity,
    pub credential: IdentityCredential,
    pub build: String,
    pub capability: ClientCapability,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerAccepted {
    pub version: u16,
    pub identity: WorkerIdentity,
    /// Attribuée uniquement par le maître après authentification.
    pub connection_epoch: String,
}

/// Capacité additionnelle : jamais intégrée dans Hello v1 afin que les pairs
/// 162 conservent exactement leur trame historique.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkerCapability {
    CandidateProbeV1,
    CandidateProbeV2,
    CandidateProbePermissionReasonsV1,
    CandidateProbeConfinementV1,
    WorkloadToolsV1,
    ReleaseLeaseV2,
    WorkspaceRepairV1,
    ParentSourceProofV1,
    ResultSlotDeadlineV1,
    OriginProofV1,
    OriginProjectContextV1,
    StartRecoveryV1,
    WorkspaceFailureV1,
    ProviderCatalogueV1,
    ModelOptionsV1,
    ProviderAccountsV1,
    ProgramCompatibilityV1,
    WorkspaceViewV1,
    WorkspaceViewCreateV1,
    ExecutionStatusV1,
    NeutralContextV1,
    SessionResumeV1,
    /// Confirmer qu'une clé privée est conservée sur ce poste.
    PrivateIdentityV1,
}

/// Cause C19 fermée partagée avec le reçu/helper ; jamais de texte fournisseur.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommitViewFailure {
    StartupUnavailable,
    TimedOut,
    PreparationExpired,
    Cancelled,
    ObjectUnavailable,
    LinkOutsideView,
    LinkCycle,
    UnsupportedPath,
    IntegrityFailed,
    ByteLimit,
    MeasuredLimit {
        kind: CommitViewLimitKind,
        observed: u64,
        maximum: u64,
    },
    DiskFull,
    AccessDenied,
    SourceUnavailable,
    SourceIdentityChanged,
    ProofUnavailable,
    MetadataCapacity,
    OperationCapacity,
    DestinationInsideRepository,
    DestinationVolumeMismatch,
    DestinationUnavailable,
    DestinationUnsafe,
    StorageSpaceUnknown,
    StopUnconfirmed,
    Unknown,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommitViewLimitKind {
    SelectedBytes,
    TreeBytes,
    ManifestBytes,
    LinkBytes,
    Entries,
    PlanBytes,
    NoticeBytes,
}
impl CommitViewFailure {
    pub fn validate(self, reason: WorkerRefusal) -> Result<(), WorkerRefusal> {
        if let Self::MeasuredLimit {
            observed, maximum, ..
        } = self
        {
            worker_require(maximum > 0 && observed > maximum)?;
        }
        worker_require(
            self == Self::Unknown
                || matches!(
                    reason,
                    WorkerRefusal::WorkspacePrepareFailed
                        | WorkerRefusal::WorkspacePrepareIncomplete
                        | WorkerRefusal::PrepareExpired
                        | WorkerRefusal::UnknownExecution
                        | WorkerRefusal::ResourceLimit
                        | WorkerRefusal::DiskFull
                        | WorkerRefusal::FilesystemAccessDenied
                ),
        )
    }
}

/// Diagnostic fermé : aucun chemin, stderr ou texte du dépôt ne passe sur le fil.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspacePrepareStage {
    Import,
    Preflight,
    CompactPlan,
    Create,
    CompactApply,
    Report,
    Unknown,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspacePrepareCause {
    GitTimeout,
    GitOutputTruncated,
    GitCommandFailed,
    GitUnavailable,
    RepoUnsupported,
    BranchExists,
    PathUnsafe,
    WorktreeLimit,
    DiskFull,
    AccessDenied,
    Unknown,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspacePrepareFailure {
    pub stage: WorkspacePrepareStage,
    pub cause: WorkspacePrepareCause,
}
impl WorkspacePrepareFailure {
    pub fn validate(self, reason: WorkerRefusal) -> Result<(), WorkerRefusal> {
        worker_require(match self.cause {
            WorkspacePrepareCause::DiskFull => reason == WorkerRefusal::DiskFull,
            WorkspacePrepareCause::AccessDenied => reason == WorkerRefusal::FilesystemAccessDenied,
            _ => reason == WorkerRefusal::WorkspacePrepareFailed,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkerStartCapacityCause {
    Unknown,
    InboundQueue,
    CommandStore,
    PreparationMetadata,
    RequestFrame,
    MasterPending,
}

impl WorkerStartCapacityCause {
    /// O(1) : code stable du domaine fermé.
    pub fn code(self) -> &'static str {
        match self {
            Self::Unknown => "unknown",
            Self::InboundQueue => "inbound_queue",
            Self::CommandStore => "command_store",
            Self::PreparationMetadata => "preparation_metadata",
            Self::RequestFrame => "request_frame",
            Self::MasterPending => "master_pending",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerHelloWithCapabilities {
    pub hello: WorkerHello,
    pub capabilities: Vec<WorkerCapability>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerAcceptedWithCapabilities {
    pub accepted: WorkerAccepted,
    /// Sous-ensemble confirmé par le maître, lié à connection_epoch.
    pub capabilities: Vec<WorkerCapability>,
}

/// Lecture d'origine, hors de l'identité et du cycle de vie d'une Task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OriginSessionProof {
    pub version: u8,
    pub environment_id: String,
    pub thread_id: String,
    pub provider_session_id: String,
    pub provider_instance_id: String,
    #[serde(default)]
    pub permissions: Option<ProviderPermissions>,
}
impl OriginSessionProof {
    /// Contrat identique pour l’attestation locale et son relais authentifié.
    pub fn validate(&self) -> Result<(), WorkerRefusal> {
        worker_require(
            matches!(self.version, 1 | 2)
                && (self.version != 1 || self.permissions.is_none())
                && !self.thread_id.is_empty()
                && self.thread_id.len() <= 2048
                && !self.thread_id.chars().any(char::is_control)
                && [
                    &self.environment_id,
                    &self.provider_session_id,
                    &self.provider_instance_id,
                ]
                .iter()
                .all(|s| !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control)),
        )?;
        if self.version == 2 {
            let parent = self
                .permissions
                .as_ref()
                .ok_or(WorkerRefusal::PermissionsChanged)?;
            validate_permissions(parent, true).map_err(|_| WorkerRefusal::PermissionsChanged)?;
            worker_require(
                parent.provider_session_id == self.provider_session_id
                    && parent.provider_instance_id == self.provider_instance_id,
            )?;
        }
        Ok(())
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum OriginProofOperation {
    Catalogue {
        parent: ProviderPermissions,
        blocked: Vec<String>,
    },
    CommunicationProject {
        root: String,
        source: CommunicationProjectSource,
        worktree: Option<String>,
    },
    Attest {
        expected_thread: String,
        proof: NativePermissionProof,
    },
    Sources {
        parent: ProviderPermissions,
        source: Option<WorkerSourceBase>,
    },
    PrepareProject {
        parent: ProviderPermissions,
        source: WorkerSourceBase,
        target_machine: String,
        project_id: Option<String>,
        #[serde(default, skip_serializing_if = "worker_is_false")]
        return_context: bool,
    },
    /// Lecture métadonnées (stat / mtime / taille / nb entrées) de chemins absolus, sans shell.
    StatPaths { paths: Vec<String> },
    /// Confirmer qu'une clé privée est bien conservée sur ce poste. Seule son
    /// empreinte circule ; la réponse est oui ou non.
    PrivateIdentity {
        agent_id: String,
        instance_id: String,
        digest: String,
    },
}

/// Empreinte lecture seule d'un fichier ou dossier surveillé par une sonde `watch.paths`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WatchedPathStat {
    pub path: String,
    pub exists: bool,
    pub is_dir: bool,
    pub entry_count: u32,
    pub total_bytes: u64,
    pub max_mtime_secs: i64,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OriginProofRequest {
    pub version: u16,
    pub correlation_id: String,
    pub connection_epoch: String,
    pub worker: WorkerIdentity,
    pub expires_at_ms: i64,
    pub request: OriginProofOperation,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum OriginProofResult {
    Catalogue {
        permission_digest: String,
        entries: Vec<serde_json::Value>,
    },
    CommunicationProject {
        project: Option<CommunicationProject>,
    },
    Attested {
        proof: OriginSessionProof,
    },
    Sources {
        permission_digest: String,
        source_error: Option<String>,
    },
    ProjectPrepared {
        permission_digest: String,
        preparation_error: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project: Option<PreparedOriginProject>,
    },
    PathsStatted {
        entries: Vec<WatchedPathStat>,
    },
    PrivateIdentity {
        known: bool,
    },
    Rejected {
        reason: WorkerRefusal,
    },
}
/// Contexte retourné par le worker d'origine après sa préparation authentifiée.
/// Aucun de ces champs ne vient des arguments d'une mission.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PreparedOriginProject {
    pub target: WorkerIdentity,
    pub credential_fingerprint: String,
    pub project_id: String,
    pub mapping: serde_json::Value,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OriginProofResponse {
    pub version: u16,
    pub correlation_id: String,
    pub connection_epoch: String,
    pub worker: WorkerIdentity,
    pub response: OriginProofResult,
}
impl OriginProofRequest {
    pub fn validate_shape(&self) -> Result<(), WorkerRefusal> {
        self.validate_shape_detailed().map_err(|(_, reason)| reason)
    }

    /// Même validation ; le nom fermé du contrôle ne contient aucune valeur reçue.
    pub fn validate_shape_detailed(&self) -> Result<(), (&'static str, WorkerRefusal)> {
        let require = |valid: bool, field: &'static str| {
            worker_require(valid).map_err(|reason| (field, reason))
        };
        self.worker
            .validate()
            .map_err(|reason| ("worker", reason))?;
        require(self.version == 1, "version")?;
        require(worker_atom(&self.correlation_id, 128), "correlation_id")?;
        require(worker_atom(&self.connection_epoch, 128), "connection_epoch")?;
        require(self.expires_at_ms > 0, "expires_at_ms")?;
        worker_serialized_size(self, 128 * 1024).map_err(|reason| ("envelope", reason))?;
        match &self.request {
            OriginProofOperation::Catalogue { parent, blocked } => {
                validate_permissions(parent, parent.source == "provider_turn")
                    .map_err(|_| ("parent", WorkerRefusal::PermissionsChanged))?;
                require(
                    blocked.len() <= 128 && blocked.iter().all(|name| worker_atom(name, 128)),
                    "blocked",
                )
            }
            OriginProofOperation::CommunicationProject { root, worktree, .. } => {
                require(worker_absolute_path(root), "root")?;
                require(
                    worktree.as_ref().is_none_or(|p| worker_absolute_path(p)),
                    "worktree",
                )
            }
            OriginProofOperation::Attest {
                expected_thread,
                proof,
            } => {
                require(worker_atom(expected_thread, 2048), "expected_thread")?;
                require(
                    proof.endpoint.len() <= 512
                        && proof.authorization.expose_for_attestation().len() <= 300,
                    "proof",
                )
            }
            OriginProofOperation::PrepareProject {
                parent,
                source,
                target_machine,
                project_id,
                ..
            } => {
                validate_permissions(parent, parent.source == "provider_turn")
                    .map_err(|_| ("parent", WorkerRefusal::PermissionsChanged))?;
                require(worker_atom(target_machine, 128), "target_machine")?;
                // Le helper objects_only sait préparer une vue sur sa propre machine.
                // Le helper sait aussi rattacher un dossier partagé local hors Git
                // ainsi qu'un dépôt Git local sur la machine source.
                require(
                    target_machine != &self.worker.machine_id
                        || matches!(source.workspace, Some(WorkspaceRequest::CommitView {}))
                        || source
                            .is_local_shared_directory(&self.worker.machine_id, target_machine)
                        || source.is_local_git_repository(&self.worker.machine_id, target_machine),
                    "target_machine",
                )?;
                require(
                    project_id.as_ref().is_none_or(|id| worker_atom(id, 128)),
                    "project_id",
                )?;
                require(
                    worker_absolute_path(&source.cwd)
                        && provider_allows_source(parent, &source.cwd),
                    "cwd",
                )?;
                require(
                    worker_base_commit(source.expected_base_commit.as_deref()),
                    "expected_base_commit",
                )?;
                worker_serialized_size(&source.workspace, 4096)
                    .map_err(|reason| ("workspace", reason))
            }
            OriginProofOperation::Sources { parent, source } => {
                validate_permissions(parent, parent.source == "provider_turn")
                    .map_err(|_| ("parent", WorkerRefusal::PermissionsChanged))?;
                if let Some(source) = source {
                    require(
                        worker_absolute_path(&source.cwd)
                            && provider_allows_source(parent, &source.cwd),
                        "cwd",
                    )?;
                    require(
                        worker_base_commit(source.expected_base_commit.as_deref()),
                        "expected_base_commit",
                    )?;
                    worker_serialized_size(&source.workspace, 4096)
                        .map_err(|reason| ("workspace", reason))?;
                }
                Ok(())
            }
            OriginProofOperation::StatPaths { paths } => {
                require(
                    !paths.is_empty()
                        && paths.len() <= MAX_WAKE_WATCH_PATHS
                        && paths
                            .iter()
                            .all(|p| worker_absolute_path(p) && p.len() <= 1024),
                    "paths",
                )?;
                Ok(())
            }
            OriginProofOperation::PrivateIdentity {
                agent_id,
                instance_id,
                digest,
            } => {
                require(worker_atom(agent_id, 256), "agent_id")?;
                require(worker_atom(instance_id, 256), "instance_id")?;
                require(
                    digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_hexdigit()),
                    "digest",
                )?;
                Ok(())
            }
        }
    }
}
impl OriginProofResponse {
    pub fn validate_shape(&self) -> Result<(), WorkerRefusal> {
        self.worker.validate()?;
        worker_require(
            self.version == 1
                && worker_atom(&self.correlation_id, 128)
                && worker_atom(&self.connection_epoch, 128),
        )?;
        worker_serialized_size(self, 128 * 1024)?;
        match &self.response {
            OriginProofResult::Catalogue {
                permission_digest,
                entries,
            } => worker_require(
                worker_digest(permission_digest)
                    && entries.len() <= 128
                    && entries.iter().all(|entry| {
                        entry
                            .get("agent_type")
                            .and_then(|v| v.as_str())
                            .is_some_and(|name| worker_atom(name, 128))
                    }),
            ),
            OriginProofResult::CommunicationProject { project } => {
                worker_require(project.as_ref().is_none_or(|p| {
                    p.host == self.worker.machine_id && worker_absolute_path(&p.root)
                }))
            }
            OriginProofResult::Attested { proof } => proof.validate(),
            OriginProofResult::Sources {
                permission_digest,
                source_error,
            } => worker_require(
                worker_digest(permission_digest)
                    && source_error.as_ref().is_none_or(|s| {
                        !s.is_empty()
                            && s.len() <= 128
                            && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
                    }),
            ),
            OriginProofResult::ProjectPrepared {
                permission_digest,
                preparation_error,
                project,
            } => {
                worker_require(
                    worker_digest(permission_digest)
                        && preparation_error.as_ref().is_none_or(|s| {
                            !s.is_empty()
                                && s.len() <= 128
                                && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
                        })
                        && (preparation_error.is_none() || project.is_none()),
                )?;
                if let Some(project) = project {
                    project.target.validate()?;
                    worker_require(
                        worker_digest(&project.credential_fingerprint)
                            && worker_atom(&project.project_id, 128)
                            && project.mapping.is_object(),
                    )?;
                    worker_serialized_size(project, 16384)?;
                }
                Ok(())
            }
            OriginProofResult::PrivateIdentity { .. } => Ok(()),
            OriginProofResult::PathsStatted { entries } => worker_require(
                entries.len() <= MAX_WAKE_WATCH_PATHS
                    && entries
                        .iter()
                        .all(|e| worker_absolute_path(&e.path) && e.path.len() <= 1024),
            ),
            OriginProofResult::Rejected { .. } => Ok(()),
        }
    }
}

/// Tuple étudié sans Prepare, création de worktree, fournisseur ou slot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CandidateProbeCandidate {
    pub candidate_id: String,
    pub project_id: String,
    pub origin_host: String,
    pub origin_cwd: String,
    pub source_root: String,
    pub remote_root: String,
    pub source_root_identity: String,
    pub relative_cwd: String,
    pub base_commit: Option<String>,
    pub agent_type: String,
    pub model: String,
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub posture: Option<SpawnPosture>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceRequest>,
}

/// Une sonde groupée est corrélée à une admission et à une époque, mais à
/// aucune Task ou réservation de capacité.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CandidateProbe {
    pub version: u16,
    pub correlation_id: String,
    pub connection_epoch: String,
    pub worker: WorkerIdentity,
    pub admission_id: String,
    pub policy_revision: u64,
    pub parent: ProviderPermissions,
    pub candidates: Vec<CandidateProbeCandidate>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CandidateProbeRefusal {
    CommandExecutionUnavailable,
    WorkloadToolUnavailable,
    ProgramUpgradeCheckPending,
    ProgramProtocolIncompatible,
    ProgramCheckUnavailable,
    InvalidRequest,
    MappingUnavailable,
    DefinitionUnavailable,
    PermissionsChanged,
    PermissionPathProtected,
    ProviderConfinementUnavailable,
    WorkspaceUnavailable,
    WorkspaceLimit,
    WorkspaceDirty,
    WorkspaceBusy,
    WorkspaceDiverged,
    WorkspaceBaseUnavailable,
    CapabilityUnavailable,
    ResourceLimit,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum CandidateProbeVerdict {
    Eligible {
        candidate_id: String,
        mapping_revision: u64,
        definition_digest: String,
        permission_digest: String,
        observed_at: i64,
    },
    Ineligible {
        candidate_id: String,
        reason: CandidateProbeRefusal,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CandidateProbeResult {
    pub version: u16,
    pub correlation_id: String,
    pub connection_epoch: String,
    pub worker: WorkerIdentity,
    pub admission_id: String,
    pub policy_revision: u64,
    pub verdicts: Vec<CandidateProbeVerdict>,
}

/// Faits hôte d'un unique relevé, transportés une fois par lot168. `None`
/// conserve l'inconnu ; il ne signifie jamais zéro ni une capacité libre.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HostResourceSnapshotV1 {
    pub source_observed_at: i64,
    pub received_at: i64,
    pub cpu_percent: Option<u8>,
    pub available_memory_percent: Option<u8>,
    pub normalized_load_percent: Option<u8>,
    pub compilation_slots: Option<u16>,
}

/// Candidat168, sans environnement privé. Le `connection_id` est une clé
/// opaque qui sera résolue exclusivement dans le registre du worker.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CandidateProbeV2Candidate {
    pub candidate_id: String,
    pub project_id: String,
    pub origin_host: String,
    pub origin_cwd: String,
    pub source_root: String,
    pub remote_root: String,
    pub source_root_identity: String,
    pub relative_cwd: String,
    pub expected_base_commit: Option<String>,
    pub engine: String,
    pub connection_id: String,
    pub agent_type: String,
    pub model: String,
    pub effort: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_optional"
    )]
    pub service_tier: Option<String>,
    #[serde(default)]
    pub workload: AutoDelegateWorkload,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub posture: Option<SpawnPosture>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceRequest>,
}

/// Commandes identifiables ; aucun nom ou argument libre n'atteint le worker.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkloadTool {
    Git,
    Cargo,
    Node,
    Python,
    Npm,
    Pnpm,
    Make,
    Docker,
    DockerCompose,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkloadToolState {
    Available,
    Absent,
    Unusable,
    Unknown,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkloadToolObservation {
    pub tool: WorkloadTool,
    pub state: WorkloadToolState,
}

/// Sonde168 groupée : elle porte les mêmes corrélations que v1 et un seul
/// relevé par machine. Elle ne constitue pas une réservation de capacité.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CandidateProbeV2 {
    /// Une reprise contrôle le dossier retenu au Prepare. La sonde ne
    /// demande ni la création de branche ni la mise à jour du dépôt.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub resume: bool,
    /// Écriture identifiée : false ne certifie pas la lecture seule d’un programme inconnu.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub requires_workspace_write: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub required_tools: Vec<WorkloadTool>,
    pub version: u16,
    pub correlation_id: String,
    pub connection_epoch: String,
    pub worker: WorkerIdentity,
    pub admission_id: String,
    pub policy_revision: u64,
    pub parent: ProviderPermissions,
    pub candidates: Vec<CandidateProbeV2Candidate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum CandidateProbeV2Verdict {
    Eligible {
        candidate_id: String,
        mapping_revision: u64,
        definition_digest: String,
        permission_digest: String,
        observed_at: i64,
    },
    Ineligible {
        candidate_id: String,
        reason: CandidateProbeRefusal,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CandidateProbeV2Result {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_observations: Vec<WorkloadToolObservation>,
    pub version: u16,
    pub correlation_id: String,
    pub connection_epoch: String,
    pub worker: WorkerIdentity,
    pub admission_id: String,
    pub policy_revision: u64,
    pub resources: HostResourceSnapshotV1,
    pub verdicts: Vec<CandidateProbeV2Verdict>,
}

impl CandidateProbe {
    /// Les appels T013 vérifient aussi l'époque et la capacité négociée. Cette
    /// garde de forme reste pure : elle n'ouvre aucun worker et ne réserve rien.
    pub fn validate_shape(&self) -> Result<(), WorkerRefusal> {
        if self.version != WORKER_CANDIDATE_PROBE_VERSION
            || self.candidates.is_empty()
            || self.candidates.len() > MAX_CANDIDATE_PROBE_CANDIDATES
        {
            return Err(WorkerRefusal::InvalidEnvelope);
        }
        let mut ids = std::collections::BTreeSet::new();
        if self.candidates.iter().any(|candidate| {
            !is_auto_candidate_id(&candidate.candidate_id) || !ids.insert(&candidate.candidate_id)
        }) {
            return Err(WorkerRefusal::InvalidEnvelope);
        }
        Ok(())
    }
}

impl CandidateProbeResult {
    /// Forme fermée du retour worker : chaque candidat de la sonde groupée
    /// reçoit exactement un verdict. Le rapprochement avec l'admission et
    /// l'époque reste fait par le maître, détenteur de ces deux faits.
    pub fn validate_shape(&self) -> Result<(), WorkerRefusal> {
        if self.version != WORKER_CANDIDATE_PROBE_VERSION
            || self.verdicts.is_empty()
            || self.verdicts.len() > MAX_CANDIDATE_PROBE_CANDIDATES
        {
            return Err(WorkerRefusal::InvalidEnvelope);
        }
        let mut ids = std::collections::BTreeSet::new();
        if self.verdicts.iter().any(|verdict| {
            let candidate_id = match verdict {
                CandidateProbeVerdict::Eligible { candidate_id, .. }
                | CandidateProbeVerdict::Ineligible { candidate_id, .. } => candidate_id,
            };
            !is_auto_candidate_id(candidate_id) || !ids.insert(candidate_id)
        }) {
            return Err(WorkerRefusal::InvalidEnvelope);
        }
        Ok(())
    }
}

impl CandidateProbeV2 {
    pub fn validate_shape(&self) -> Result<(), WorkerRefusal> {
        if (self.requires_workspace_write && self.required_tools.is_empty())
            || self.required_tools.len() > 9
            || self
                .required_tools
                .iter()
                .enumerate()
                .any(|(i, tool)| self.required_tools[..i].contains(tool))
        {
            return Err(WorkerRefusal::InvalidEnvelope);
        }
        if self.version != WORKER_CANDIDATE_PROBE_V2_VERSION
            || self.candidates.is_empty()
            || self.candidates.len() > MAX_CANDIDATE_PROBE_V2_CANDIDATES
        {
            return Err(WorkerRefusal::InvalidEnvelope);
        }
        let mut ids = std::collections::BTreeSet::new();
        if self.candidates.iter().any(|candidate| {
            !is_routing_candidate_id(&candidate.candidate_id)
                || candidate
                    .service_tier
                    .as_deref()
                    .is_some_and(|tier| !crate::provider_catalogue::catalogue_token(tier))
                || !ids.insert(&candidate.candidate_id)
        }) {
            return Err(WorkerRefusal::InvalidEnvelope);
        }
        Ok(())
    }
}

impl CandidateProbeV2Result {
    pub fn validate_shape(&self) -> Result<(), WorkerRefusal> {
        if self.tool_observations.len() > 9
            || self.tool_observations.iter().enumerate().any(|(i, fact)| {
                self.tool_observations[..i]
                    .iter()
                    .any(|old| old.tool == fact.tool)
            })
        {
            return Err(WorkerRefusal::InvalidEnvelope);
        }
        if self.version != WORKER_CANDIDATE_PROBE_V2_VERSION
            || self.verdicts.is_empty()
            || self.verdicts.len() > MAX_CANDIDATE_PROBE_V2_CANDIDATES
        {
            return Err(WorkerRefusal::InvalidEnvelope);
        }
        let mut ids = std::collections::BTreeSet::new();
        if self.verdicts.iter().any(|verdict| {
            let id = match verdict {
                CandidateProbeV2Verdict::Eligible { candidate_id, .. }
                | CandidateProbeV2Verdict::Ineligible { candidate_id, .. } => candidate_id,
            };
            !is_routing_candidate_id(id) || !ids.insert(id)
        }) {
            return Err(WorkerRefusal::InvalidEnvelope);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RemotePlacement {
    pub machine_id: String,
    pub worker_id: String,
    pub provisioning_revision: u64,
    pub project_id: String,
    pub mapping_revision: u64,
    pub origin_host: String,
    pub origin_cwd: String,
    pub source_root_identity: String,
    pub relative_cwd: String,
    pub execution_cwd: String,
    pub base_commit: Option<String>,
    pub definition_digest: String,
    pub permission_digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerCommandIdentity {
    pub command_id: String,
    pub task_id: String,
    pub instance_id: String,
    pub generation: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerResultIdentity {
    pub command: WorkerCommandIdentity,
    pub mission_id: String,
    pub round: u32,
    pub execution_id: String,
    pub execution_generation: u64,
}

/// Identité de l'ancien enfant donnée par le maître après contrôle de propriété.
/// L'identifiant fournisseur reste sur la machine d'exécution.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerSessionResume {
    pub child_id: String,
    pub execution_cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<serde_json::Value>,
}

/// Préparation avant réservation Fleet : aucune empreinte enfant inventée.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerPrepare {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_optional"
    )]
    pub resume: Option<WorkerSessionResume>,
    pub machine_id: String,
    pub project_id: String,
    pub provisioning_revision: u64,
    pub mapping_revision: u64,
    pub origin_host: String,
    pub origin_cwd: String,
    pub source_root: String,
    pub remote_root: String,
    pub source_root_identity: String,
    pub relative_cwd: String,
    pub base_commit: Option<String>,
    pub agent_type: String,
    pub model: String,
    pub effort: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_optional"
    )]
    pub service_tier: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_optional"
    )]
    pub posture: Option<SpawnPosture>,
    pub parent: ProviderPermissions,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_optional"
    )]
    pub workspace: Option<WorkspaceRequest>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerPrepared {
    pub placement: RemotePlacement,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<serde_json::Value>,
    pub token: String,
    pub definition: ResolvedAgentDefinition,
    /// Politique projetée existante ; pas un fait fournisseur avant spawn.
    pub child_policy: serde_json::Value,
    pub effective_posture: SpawnPosture,
    pub prepared_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerStart {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_optional"
    )]
    pub resume_child_id: Option<String>,
    pub prepared_token: String,
    pub child_id: String,
    pub mission_id: String,
    pub forward_child_requests: bool,
    /// Lecteur neutre : émis seulement après négociation NeutralContextV1.
    #[serde(default, skip_serializing_if = "worker_is_false")]
    pub neutral_context: bool,
    pub placement: RemotePlacement,
    pub definition: ResolvedAgentDefinition,
    /// Politique projetée existante ; pas un fait fournisseur avant spawn.
    pub child_policy: serde_json::Value,
    pub effective_posture: SpawnPosture,
    pub deadline_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerReleasePermit {
    pub permit_id: String,
    pub command_digest: String,
    pub permission_revision: u64,
    pub mapping_revision: u64,
    pub provisioning_revision: u64,
    pub issued_at: i64,
    pub expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerResultSlot {
    pub identity: WorkerResultIdentity,
    /// Empreinte de l'admission, jamais celle d'un résultat encore inconnu.
    pub admission_digest: String,
}

/// Blob immuable écrit par le seul wrapper ; aucune preuve ne dépend de la
/// survie de sa connexion après publication.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteResultEnvelope {
    pub worker: WorkerIdentity,
    pub identity: WorkerResultIdentity,
    pub message_id: String,
    pub body: String,
    pub digest: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteResultDiscardReason {
    Cancelled,
    StaleRound,
    ObsoleteExecution,
    Expired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteResultDeferredReason {
    QuotaHold,
    ExecutionSettlementPending,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum RemoteResultDisposition {
    Accepted {},
    DiscardedTerminal {
        reason: RemoteResultDiscardReason,
    },
    RejectedConflict {},
    Deferred {
        reason: RemoteResultDeferredReason,
        retry_after: i64,
    },
}

impl RemoteResultDisposition {
    pub fn is_final(&self) -> bool {
        !matches!(self, Self::Deferred { .. })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerResultDisposition {
    pub identity: WorkerResultIdentity,
    pub result_digest: String,
    pub disposition: RemoteResultDisposition,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkerCommandPhase {
    Reserved,
    Marked,
    ReleaseAuthorized,
    Released,
    Terminal,
    Refused,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkerStartupFailure {
    CommandMissing,
    NegotiationFailed,
    InvalidStatus,
    ExitedBeforeReady,
    /// Le programme a refusé le modèle demandé à l'ouverture de session.
    ModelNotAccepted,
}
impl WorkerStartupFailure {
    pub fn code(self) -> &'static str {
        match self {
            Self::ModelNotAccepted => "model_not_accepted",
            Self::CommandMissing => "command_missing",
            Self::NegotiationFailed => "negotiation_failed",
            Self::InvalidStatus => "invalid_status",
            Self::ExitedBeforeReady => "exited_before_ready",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerObservation {
    /// Diagnostic fermé du bootstrap, jamais stderr/argv/secret fournisseur.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub startup_failure: Option<WorkerStartupFailure>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_optional"
    )]
    pub workspace: Option<serde_json::Value>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_optional"
    )]
    pub permission_digest: Option<String>,
    pub phase: WorkerCommandPhase,
    #[serde(default)]
    pub native_ready: bool,
    pub exit_code: Option<i32>,
    pub observed_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerJournalFragment {
    pub seq: u64,
    pub offset: u64,
    #[serde(rename = "final")]
    pub final_fragment: bool,
    #[serde(with = "base64_bytes")]
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkerSlotClosureProof {
    NeverDispatched,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "scope", rename_all = "snake_case", deny_unknown_fields)]
pub enum WorkerCancelScope {
    Command {},
    /// La fermeture d'un slot ne tue jamais le wrapper réutilisé.
    ResultSlot {
        slot: WorkerResultSlot,
        proof: WorkerSlotClosureProof,
    },
}

/// Marqueur non lançable du contrôle Worktree avant Task durable.
/// Les jetons de préparation normaux sont des UUID, jamais cette valeur.
pub const WORKER_INSPECTION_TOKEN: &str = "inspect-only-v1";

fn worker_is_false(value: &bool) -> bool {
    !*value
}

/// Lecture Git bornée sur la machine du parent natif, sans transfert ni lancement.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerSourceBase {
    pub cwd: String,
    pub expected_base_commit: Option<String>,
    pub workspace: Option<WorkspaceRequest>,
    pub workload: AutoDelegateWorkload,
}

impl WorkerSourceBase {
    /// Forme déjà prise en charge par le helper local, sans copie ni dépôt créé.
    pub fn is_local_shared_directory(&self, origin: &str, target: &str) -> bool {
        origin == target
            && self.expected_base_commit.is_none()
            && self.workload == AutoDelegateWorkload::General
            && matches!(self.workspace, None | Some(WorkspaceRequest::Shared {}))
    }

    /// Dépôt Git local sur la même machine : rattachement direct sans SSH ni copie.
    pub fn is_local_git_repository(&self, origin: &str, target: &str) -> bool {
        origin == target && self.expected_base_commit.is_some()
    }
}

/// Réparation explicite185 : aucun identifiant d'enfant ou de fournisseur libre.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceRepairActionV1 {
    Observe,
    Prepare,
    Commit,
    Publish,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceRepairRequestV1 {
    pub request_id: String,
    pub target_cwd: String,
    pub expected_head: String,
}
impl WorkspaceRepairRequestV1 {
    pub fn validate(&self) -> Result<(), WorkerRefusal> {
        let path = std::path::Path::new(&self.target_cwd);
        worker_require(
            !self.request_id.is_empty()
                && self.request_id.len() <= 128
                && !self.request_id.chars().any(char::is_control)
                && self.target_cwd.len() <= 4096
                && !self.target_cwd.chars().any(char::is_control)
                && path.is_absolute()
                && !path
                    .components()
                    .any(|c| matches!(c, std::path::Component::ParentDir))
                && self.expected_head.len() == 40
                && self.expected_head.bytes().all(|b| b.is_ascii_hexdigit()),
        )
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceRepairStatusV1 {
    pub request: WorkspaceRepairRequestV1,
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prepared: Option<WorkerPrepared>,
    /// Preuve worker privée, retournée seulement au parent propriétaire.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proof: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}
impl WorkspaceRepairStatusV1 {
    pub fn blocks_dispatch(&self) -> bool {
        !matches!(self.phase.as_str(), "published" | "refused")
    }
}
/// Mêmes champs de routage que PrepareV2, pour une reprise PrepareFenced.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerFencedRouting {
    pub workload: AutoDelegateWorkload,
    pub connection_id: String,
    pub engine: String,
    pub expected_definition_digest: String,
    pub expected_permission_digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum WorkerRequestOperation {
    /// Clôture propriétaire, jamais retrait de fichiers ou lancement.
    ConserveCommitView {
        prepare_digest: String,
    },
    ReadCommitViewFile {
        execution: WorkerResultIdentity,
        path: String,
    },
    /// Exécution d'une porte déterministe (`argv` sans shell) dans le worktree attesté
    /// d'une tâche productrice de convergence bornée (Spec 314).
    RunDeterministicGate {
        execution: WorkerResultIdentity,
        expected_commit: String,
        argv: Vec<String>,
        timeout_secs: u64,
    },
    /// Une enveloppe de diagnostic seulement, jamais une nouvelle autorité.
    PrepareDiagnosed {
        prepare: Box<WorkerRequestOperation>,
    },
    RepairWorkspace {
        repair: WorkspaceRepairRequestV1,
        action: WorkspaceRepairActionV1,
        expires_at: i64,
    },
    Prepare {
        prepare: WorkerPrepare,
    },
    /// Sélection168, uniquement après négociation CandidateProbeV2 sur cette connexion.
    /// WorkerPrepare162 reste intact : aucun champ nouveau envoyé aux anciens pairs.
    PrepareV2 {
        prepare: WorkerPrepare,
        /// Lecture seule Worktree ; aucun état lançable ni effet avant Task.
        #[serde(default, skip_serializing_if = "worker_is_false")]
        inspect_only: bool,
        workload: AutoDelegateWorkload,
        connection_id: String,
        engine: String,
        expected_definition_digest: String,
        expected_permission_digest: String,
    },
    /// Réemploie un worktree attesté après fence du Start précédent.
    PrepareFenced {
        previous: WorkerCommandIdentity,
        prepare: WorkerPrepare,
        placement: RemotePlacement,
        workspace: Option<serde_json::Value>,
        /// Sélection168 d'un reçu PrepareV2 : revalidée comme PrepareV2 puis
        /// conservée jusqu'à Release. Absent seulement pour un reçu Prepare162.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        routing: Option<WorkerFencedRouting>,
    },
    ParentProof {
        parent: ProviderPermissions,
        expected_revision: u64,
    },
    ParentSourceProof {
        parent: ProviderPermissions,
        source: WorkerSourceBase,
    },
    Start {
        start: WorkerStart,
    },
    StartDetailed {
        start: WorkerStart,
    },
    FenceUnstarted {
        placement: RemotePlacement,
        deadline_at: i64,
    },
    ReserveResultSlot {
        slot: WorkerResultSlot,
    },
    ReserveResultSlotUntil {
        slot: WorkerResultSlot,
        expires_at_ms: i64,
    },
    Release {
        permit: WorkerReleasePermit,
    },
    Reconcile {},
    ExecutionStatus {},
    Cancel {
        target: WorkerCancelScope,
    },
    JournalPage {
        after_seq: u64,
        limit: u32,
    },
    ResultDisposition {
        result: WorkerResultDisposition,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum WorkerResponseOperation {
    CommitViewFile {
        execution: WorkerResultIdentity,
        path: String,
        available: bool,
        reason: Option<WorkerRefusal>,
        failure: Option<CommitViewFailure>,
    },
    DeterministicGateResult {
        execution: WorkerResultIdentity,
        passed: bool,
        exit_code: Option<i32>,
        timed_out: bool,
        duration_ms: u64,
        output_excerpt: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    CommitViewRejected {
        reason: WorkerRefusal,
        failure: CommitViewFailure,
    },
    CommitViewConserved {
        prepare_digest: String,
    },
    WorkspaceRejected {
        reason: WorkerRefusal,
        failure: WorkspacePrepareFailure,
    },
    WorkspaceRepair {
        status: WorkspaceRepairStatusV1,
    },
    Prepared {
        prepared: WorkerPrepared,
    },
    ParentProof {
        parent: ProviderPermissions,
        permission_digest: String,
    },
    ParentSourceProof {
        permission_digest: String,
        source_error: Option<String>,
    },
    ReadyToRelease {
        ready_at: i64,
    },
    ResultSlotReserved {
        slot: WorkerResultSlot,
        slot_id: String,
    },
    Released {},
    Observation {
        observation: WorkerObservation,
    },
    JournalPage {
        fragments: Vec<WorkerJournalFragment>,
        through_seq: Option<u64>,
        more: bool,
    },
    FinalResult {
        result: RemoteResultEnvelope,
    },
    DispositionRecorded {
        result: WorkerResultDisposition,
    },
    Rejected {
        reason: WorkerRefusal,
    },
    StartRejected {
        reason: WorkerRefusal,
        cause: WorkerStartCapacityCause,
    },
    StartFenced {},
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerRequest {
    pub version: u16,
    pub correlation_id: String,
    pub connection_epoch: String,
    pub worker: WorkerIdentity,
    pub command: WorkerCommandIdentity,
    pub request: WorkerRequestOperation,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerResponse {
    pub version: u16,
    pub correlation_id: String,
    pub connection_epoch: String,
    pub worker: WorkerIdentity,
    pub command: WorkerCommandIdentity,
    pub response: WorkerResponseOperation,
}

fn worker_atom(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && !value.chars().any(bridget_core::is_disallowed_control)
}

fn worker_revision(value: u64) -> bool {
    value > 0 && value <= HUMAN_LINEAGE_MAX_SEQ
}

fn worker_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn worker_absolute_path(value: &str) -> bool {
    worker_atom(value, MAX_WORKER_PATH_BYTES)
        && std::path::Path::new(value).is_absolute()
        && !std::path::Path::new(value)
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
}

fn worker_relative_path(value: &str) -> bool {
    // "." désigne la racine ; aucun composant parent ni préfixe absolu.
    worker_atom(value, MAX_WORKER_PATH_BYTES)
        && !std::path::Path::new(value).is_absolute()
        && std::path::Path::new(value).components().all(|c| {
            matches!(
                c,
                std::path::Component::Normal(_) | std::path::Component::CurDir
            )
        })
}

/// Chemin littéral de manifeste : pas de dossier courant, parent ni préfixe.
pub fn commit_view_file_path(value: &str) -> bool {
    worker_relative_path(value)
        && !value.contains('\\')
        && value
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..")
}

fn worker_base_commit(value: Option<&str>) -> bool {
    value.is_none_or(|s| {
        matches!(s.len(), 40 | 64)
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn worker_require(valid: bool) -> Result<(), WorkerRefusal> {
    valid.then_some(()).ok_or(WorkerRefusal::InvalidEnvelope)
}

fn worker_serialized_size<T: Serialize>(value: &T, max: usize) -> Result<(), WorkerRefusal> {
    let size = serde_json::to_vec(value)
        .map_err(|_| WorkerRefusal::InvalidEnvelope)?
        .len();
    if size > max {
        Err(WorkerRefusal::ResourceLimit)
    } else {
        Ok(())
    }
}

impl WorkerIdentity {
    pub fn validate(&self) -> Result<(), WorkerRefusal> {
        worker_require(
            worker_atom(&self.machine_id, MAX_WORKER_ATOM_BYTES)
                && worker_atom(&self.worker_id, MAX_WORKER_ATOM_BYTES)
                && worker_revision(self.provisioning_revision),
        )
    }
}

impl WorkerHello {
    pub fn validate(&self) -> Result<(), WorkerRefusal> {
        if self.version != REMOTE_WORKER_VERSION {
            return Err(WorkerRefusal::UnsupportedVersion);
        }
        if self.capability != ClientCapability::RemoteWorkerV1 {
            return Err(WorkerRefusal::CapabilityRequired);
        }
        self.identity.validate()?;
        worker_require(
            worker_atom(&self.build, MAX_WORKER_ATOM_BYTES)
                && worker_atom(
                    self.credential.expose_for_attestation(),
                    MAX_WORKER_PATH_BYTES,
                ),
        )
    }
}

impl WorkerAccepted {
    pub fn validate(&self) -> Result<(), WorkerRefusal> {
        if self.version != REMOTE_WORKER_VERSION {
            return Err(WorkerRefusal::UnsupportedVersion);
        }
        self.identity.validate()?;
        worker_require(worker_atom(&self.connection_epoch, MAX_WORKER_ATOM_BYTES))
    }
}

impl RemotePlacement {
    pub fn validate(&self) -> Result<(), WorkerRefusal> {
        worker_require(
            [
                &self.machine_id,
                &self.worker_id,
                &self.project_id,
                &self.origin_host,
                &self.source_root_identity,
            ]
            .iter()
            .all(|s| worker_atom(s, MAX_WORKER_ATOM_BYTES))
                && worker_revision(self.provisioning_revision)
                && worker_revision(self.mapping_revision)
                && worker_absolute_path(&self.origin_cwd)
                && worker_absolute_path(&self.execution_cwd)
                && worker_relative_path(&self.relative_cwd)
                && worker_base_commit(self.base_commit.as_deref())
                && worker_digest(&self.definition_digest)
                && worker_digest(&self.permission_digest),
        )
    }

    pub fn matches_worker(&self, worker: &WorkerIdentity) -> bool {
        self.machine_id == worker.machine_id
            && self.worker_id == worker.worker_id
            && self.provisioning_revision == worker.provisioning_revision
    }
}

impl WorkerCommandIdentity {
    /// Prepare précède Fleet : aucune identité de processus n'est encore réservée.
    pub fn validate_preparation(&self) -> Result<(), WorkerRefusal> {
        worker_require(
            worker_atom(&self.command_id, MAX_WORKER_ATOM_BYTES)
                && worker_atom(&self.task_id, MAX_WORKER_ATOM_BYTES)
                && self.instance_id.is_empty()
                && self.generation == 0,
        )
    }

    pub fn validate(&self) -> Result<(), WorkerRefusal> {
        worker_require(
            [&self.command_id, &self.task_id, &self.instance_id]
                .iter()
                .all(|s| worker_atom(s, MAX_WORKER_ATOM_BYTES))
                && worker_revision(self.generation),
        )
    }
}

impl WorkerResultIdentity {
    pub fn validate(&self) -> Result<(), WorkerRefusal> {
        self.command.validate()?;
        worker_require(
            worker_atom(&self.mission_id, MAX_WORKER_ATOM_BYTES)
                && worker_atom(&self.execution_id, MAX_WORKER_ATOM_BYTES)
                && self.round <= 8
                && worker_revision(self.execution_generation),
        )
    }
}

impl WorkerResultSlot {
    pub fn validate(&self) -> Result<(), WorkerRefusal> {
        self.identity.validate()?;
        worker_require(worker_digest(&self.admission_digest))
    }
}

impl RemoteResultEnvelope {
    /// Empreinte de tous les champs immuables, sauf l'empreinte elle-même.
    pub fn canonical_digest(&self) -> Result<String, serde_json::Error> {
        use sha2::{Digest, Sha256};
        let bytes =
            serde_json::to_vec(&(&self.worker, &self.identity, &self.message_id, &self.body))?;
        Ok(format!("{:x}", Sha256::digest(bytes)))
    }

    pub fn validate(&self) -> Result<(), WorkerRefusal> {
        self.worker.validate()?;
        self.identity.validate()?;
        worker_require(
            worker_atom(&self.message_id, MAX_WORKER_ATOM_BYTES)
                && !self.body.trim().is_empty()
                && self.body.len() <= MAX_WORKER_RESULT_BODY_BYTES
                && worker_digest(&self.digest),
        )?;
        worker_serialized_size(self, MAX_WORKER_RESULT_ENVELOPE_BYTES)?;
        worker_require(
            self.canonical_digest()
                .map_err(|_| WorkerRefusal::InvalidEnvelope)?
                == self.digest,
        )
    }
}

impl WorkerResultDisposition {
    pub fn validate(&self) -> Result<(), WorkerRefusal> {
        self.identity.validate()?;
        worker_require(
            worker_digest(&self.result_digest)
                && !matches!(self.disposition, RemoteResultDisposition::Deferred { retry_after, .. } if retry_after < 0),
        )
    }
}

impl WorkerPrepare {
    pub fn validate(&self) -> Result<(), WorkerRefusal> {
        if let Some(resume) = &self.resume {
            worker_require(
                uuid::Uuid::parse_str(&resume.child_id).is_ok()
                    && worker_absolute_path(&resume.execution_cwd)
                    && !matches!(self.workspace, Some(WorkspaceRequest::CommitView {}))
                    && matches!(self.workspace, Some(WorkspaceRequest::Worktree { .. }))
                        == resume.worktree.is_some(),
            )?;
        }
        worker_require(
            self.service_tier
                .as_deref()
                .is_none_or(crate::provider_catalogue::catalogue_token),
        )?;
        worker_require(
            [
                &self.machine_id,
                &self.project_id,
                &self.origin_host,
                &self.source_root_identity,
                &self.agent_type,
                &self.model,
            ]
            .iter()
            .all(|s| worker_atom(s, MAX_WORKER_ATOM_BYTES))
                && self
                    .effort
                    .as_ref()
                    .is_none_or(|s| worker_atom(s, MAX_WORKER_ATOM_BYTES))
                && worker_revision(self.provisioning_revision)
                && worker_revision(self.mapping_revision)
                && [&self.origin_cwd, &self.source_root, &self.remote_root]
                    .iter()
                    .all(|s| worker_absolute_path(s))
                && worker_relative_path(&self.relative_cwd)
                && worker_base_commit(self.base_commit.as_deref())
                && (provider_allows_source(&self.parent, &self.origin_cwd)
                    || (matches!(self.workspace, Some(WorkspaceRequest::CommitView {}))
                        && self.posture == Some(SpawnPosture::Discovery)
                        && self.base_commit.is_some()
                        && self.relative_cwd == "."
                        && self.origin_cwd == self.source_root
                        && worker_absolute_path(&self.parent.cwd)
                        && std::path::Path::new(&self.parent.cwd).starts_with(&self.source_root))),
        )?;
        if let Some(WorkspaceRequest::Worktree { base_ref, branch }) = &self.workspace {
            worker_require([base_ref, branch].iter().all(|value| {
                value
                    .as_ref()
                    .is_none_or(|s| worker_atom(s, MAX_WORKER_ATOM_BYTES))
            }))?;
        }
        validate_permissions(&self.parent, self.parent.source == "provider_turn")
            .map_err(|_| WorkerRefusal::PermissionsChanged)
    }
}

impl WorkerStart {
    pub fn validate(&self) -> Result<(), WorkerRefusal> {
        worker_require(
            self.resume_child_id
                .as_ref()
                .is_none_or(|id| !self.neutral_context && uuid::Uuid::parse_str(id).is_ok()),
        )?;
        self.placement.validate()?;
        worker_require(
            worker_atom(&self.prepared_token, MAX_WORKER_ATOM_BYTES)
                && worker_atom(&self.child_id, MAX_WORKER_ATOM_BYTES)
                && worker_atom(&self.mission_id, MAX_WORKER_ATOM_BYTES)
                && self.deadline_at >= 0
                && self.definition.digest == self.placement.definition_digest
                && self.child_policy.is_object(),
        )?;
        worker_serialized_size(&self.child_policy, 64 * 1024)
    }
}

impl WorkerReleasePermit {
    pub fn validate(&self) -> Result<(), WorkerRefusal> {
        worker_require(
            worker_atom(&self.permit_id, MAX_WORKER_ATOM_BYTES)
                && worker_digest(&self.command_digest)
                && worker_revision(self.permission_revision)
                && worker_revision(self.mapping_revision)
                && worker_revision(self.provisioning_revision)
                && self.issued_at >= 0
                && self.expires_at > self.issued_at
                && self.expires_at.saturating_sub(self.issued_at) <= WORKER_RELEASE_LEASE_SECS,
        )
    }
}

fn is_worker_routing_engine(engine: &str) -> bool {
    matches!(engine, "codex" | "claude" | "antigravity" | "cursor")
}

impl WorkerRequest {
    /// Valide le contrat, pas l'autorité : le maître/worker doit encore comparer
    /// connexion, canon durable, permissions et délais avec ses propres faits.
    pub fn validate(&self) -> Result<(), WorkerRefusal> {
        if self.version != REMOTE_WORKER_VERSION {
            return Err(WorkerRefusal::UnsupportedVersion);
        }
        self.worker.validate()?;
        if matches!(
            &self.request,
            WorkerRequestOperation::Prepare { .. }
                | WorkerRequestOperation::PrepareDiagnosed { .. }
                | WorkerRequestOperation::PrepareV2 { .. }
                | WorkerRequestOperation::PrepareFenced { .. }
                | WorkerRequestOperation::ConserveCommitView { .. }
        ) {
            self.command.validate_preparation()?;
        } else {
            self.command.validate()?;
        }
        worker_require(
            worker_atom(&self.correlation_id, MAX_WORKER_ATOM_BYTES)
                && worker_atom(&self.connection_epoch, MAX_WORKER_ATOM_BYTES),
        )?;
        worker_serialized_size(self, MAX_WORKER_FRAME_BYTES - WORKER_FRAME_ENVELOPE_RESERVE)?;
        match &self.request {
            WorkerRequestOperation::ReadCommitViewFile { execution, path } => {
                execution.validate()?;
                worker_require(execution.command == self.command && commit_view_file_path(path))
            }
            WorkerRequestOperation::RunDeterministicGate {
                execution,
                expected_commit,
                argv,
                timeout_secs,
            } => {
                execution.validate()?;
                worker_require(
                    execution.command == self.command
                        && expected_commit.len() == 40
                        && expected_commit.bytes().all(|b| b.is_ascii_hexdigit())
                        && !argv.is_empty()
                        && argv.len() <= MAX_GATE_ARGV
                        && !argv[0].trim().is_empty()
                        && argv.iter().all(|a| {
                            a.len() <= MAX_GATE_ARG_BYTES
                                && !a.chars().any(bridget_core::is_disallowed_control)
                        })
                        && (MIN_GATE_TIMEOUT_SECS..=MAX_GATE_TIMEOUT_SECS).contains(timeout_secs),
                )
            }
            WorkerRequestOperation::ConserveCommitView { prepare_digest } => {
                worker_require(worker_digest(prepare_digest))
            }
            WorkerRequestOperation::PrepareDiagnosed { prepare } => {
                worker_require(matches!(
                    prepare.as_ref(),
                    WorkerRequestOperation::Prepare { .. }
                        | WorkerRequestOperation::PrepareV2 { .. }
                ))?;
                let mut inner = self.clone();
                inner.request = *prepare.clone();
                inner.validate()
            }
            WorkerRequestOperation::Prepare { prepare } => {
                prepare.validate()?;
                worker_require(
                    prepare.machine_id == self.worker.machine_id
                        && prepare.provisioning_revision == self.worker.provisioning_revision,
                )
            }
            WorkerRequestOperation::PrepareV2 {
                prepare,
                inspect_only,
                workload: _,
                connection_id,
                engine,
                expected_definition_digest,
                expected_permission_digest,
            } => {
                prepare.validate()?;
                worker_require(
                    prepare.machine_id == self.worker.machine_id
                        && prepare.provisioning_revision == self.worker.provisioning_revision
                        && (!*inspect_only
                            || matches!(
                                prepare.workspace,
                                Some(
                                    WorkspaceRequest::Worktree { .. }
                                        | WorkspaceRequest::CommitView {}
                                )
                            ))
                        && worker_atom(connection_id, MAX_WORKER_ATOM_BYTES)
                        && is_worker_routing_engine(engine.as_str())
                        && worker_digest(expected_definition_digest)
                        && worker_digest(expected_permission_digest),
                )
            }
            WorkerRequestOperation::PrepareFenced {
                previous,
                prepare,
                placement,
                workspace,
                routing,
            } => {
                previous.validate()?;
                if let Some(routing) = routing {
                    worker_require(
                        worker_atom(&routing.connection_id, MAX_WORKER_ATOM_BYTES)
                            && is_worker_routing_engine(routing.engine.as_str())
                            && worker_digest(&routing.expected_definition_digest)
                            && worker_digest(&routing.expected_permission_digest),
                    )?;
                }
                prepare.validate()?;
                placement.validate()?;
                worker_require(
                    previous.task_id == self.command.task_id
                        && previous.command_id != self.command.command_id
                        && prepare.machine_id == self.worker.machine_id
                        && prepare.provisioning_revision == self.worker.provisioning_revision
                        && placement.matches_worker(&self.worker)
                        && (matches!((&prepare.workspace, workspace),
                        (Some(WorkspaceRequest::Worktree { .. }|WorkspaceRequest::CommitView {}), Some(value)) if value.is_object())
                            || matches!(
                                (&prepare.workspace, workspace),
                                (Some(WorkspaceRequest::Shared {}), None)
                            )),
                )?;
                worker_serialized_size(workspace, 64 * 1024)
            }
            WorkerRequestOperation::ParentProof {
                parent,
                expected_revision,
            } => {
                worker_require(parent.revision == *expected_revision)?;
                validate_permissions(parent, parent.source == "provider_turn")
                    .map_err(|_| WorkerRefusal::PermissionsChanged)
            }
            WorkerRequestOperation::ParentSourceProof { parent, source } => {
                validate_permissions(parent, parent.source == "provider_turn")
                    .map_err(|_| WorkerRefusal::PermissionsChanged)?;
                worker_require(
                    worker_absolute_path(&source.cwd)
                        && provider_allows_source(parent, &source.cwd)
                        && worker_base_commit(source.expected_base_commit.as_deref()),
                )?;
                worker_serialized_size(&source.workspace, 4096)
            }
            WorkerRequestOperation::RepairWorkspace {
                repair,
                action,
                expires_at,
            } => {
                repair.validate()?;
                worker_require(if *action == WorkspaceRepairActionV1::Observe {
                    *expires_at == 0
                } else {
                    *expires_at > 0
                })
            }
            WorkerRequestOperation::Start { start }
            | WorkerRequestOperation::StartDetailed { start } => {
                start.validate()?;
                worker_require(start.placement.matches_worker(&self.worker))
            }
            WorkerRequestOperation::FenceUnstarted {
                placement,
                deadline_at,
            } => {
                placement.validate()?;
                worker_require(placement.matches_worker(&self.worker) && *deadline_at > 0)
            }
            WorkerRequestOperation::ReserveResultSlot { slot }
            | WorkerRequestOperation::ReserveResultSlotUntil { slot, .. } => {
                if let WorkerRequestOperation::ReserveResultSlotUntil { expires_at_ms, .. } =
                    &self.request
                {
                    worker_require(*expires_at_ms > 0)?;
                }
                slot.validate()?;
                worker_require(slot.identity.command == self.command)
            }
            WorkerRequestOperation::Release { permit } => {
                permit.validate()?;
                worker_require(permit.provisioning_revision == self.worker.provisioning_revision)
            }
            WorkerRequestOperation::Cancel {
                target: WorkerCancelScope::ResultSlot { slot, .. },
            } => {
                slot.validate()?;
                worker_require(slot.identity.command == self.command)
            }
            WorkerRequestOperation::JournalPage { after_seq, limit } => worker_require(
                *after_seq <= HUMAN_LINEAGE_MAX_SEQ
                    && *limit > 0
                    && *limit as usize <= MAX_WORKER_JOURNAL_FRAGMENTS,
            ),
            WorkerRequestOperation::ResultDisposition { result } => {
                result.validate()?;
                worker_require(result.identity.command == self.command)
            }
            WorkerRequestOperation::Reconcile {}
            | WorkerRequestOperation::ExecutionStatus {}
            | WorkerRequestOperation::Cancel { .. } => Ok(()),
        }
    }
}

impl WorkerRequestOperation {
    pub fn requires_session_resume(&self) -> bool {
        match self {
            Self::Prepare { prepare }
            | Self::PrepareV2 { prepare, .. }
            | Self::PrepareFenced { prepare, .. } => prepare.resume.is_some(),
            Self::PrepareDiagnosed { prepare } => prepare.requires_session_resume(),
            Self::Start { start } | Self::StartDetailed { start } => {
                start.resume_child_id.is_some()
            }
            _ => false,
        }
    }

    pub fn requires_provider_accounts(&self) -> bool {
        match self {
            Self::Start { start } | Self::StartDetailed { start } => {
                start.definition.codex_home.is_some()
                    || start.definition.capabilities.account_profiles
            }
            _ => false,
        }
    }
    pub fn requires_model_options(&self) -> bool {
        match self {
            Self::Prepare { prepare }
            | Self::PrepareV2 { prepare, .. }
            | Self::PrepareFenced { prepare, .. } => prepare.service_tier.is_some(),
            Self::PrepareDiagnosed { prepare } => prepare.requires_model_options(),
            _ => false,
        }
    }

    pub fn requires_commit_view_reader(&self) -> bool {
        matches!(
            self,
            Self::ConserveCommitView { .. } | Self::ReadCommitViewFile { .. }
        ) || matches!(self,Self::PrepareFenced{prepare,..}
                if matches!(prepare.workspace,Some(WorkspaceRequest::CommitView{})))
    }

    pub fn requires_commit_view_creation(&self) -> bool {
        match self {
            Self::Prepare { prepare } | Self::PrepareV2 { prepare, .. } => {
                matches!(prepare.workspace, Some(WorkspaceRequest::CommitView {}))
            }
            Self::PrepareDiagnosed { prepare } => prepare.requires_commit_view_creation(),
            _ => false,
        }
    }
}

impl WorkerResponse {
    pub fn validate(&self) -> Result<(), WorkerRefusal> {
        if self.version != REMOTE_WORKER_VERSION {
            return Err(WorkerRefusal::UnsupportedVersion);
        }
        self.worker.validate()?;
        if matches!(
            &self.response,
            WorkerResponseOperation::Prepared { .. }
                | WorkerResponseOperation::WorkspaceRejected { .. }
                | WorkerResponseOperation::CommitViewConserved { .. }
                | WorkerResponseOperation::CommitViewRejected { .. }
        ) || (matches!(&self.response, WorkerResponseOperation::Rejected { .. })
            && self.command.instance_id.is_empty()
            && self.command.generation == 0)
        {
            self.command.validate_preparation()?;
        } else {
            self.command.validate()?;
        }
        worker_require(
            worker_atom(&self.correlation_id, MAX_WORKER_ATOM_BYTES)
                && worker_atom(&self.connection_epoch, MAX_WORKER_ATOM_BYTES),
        )?;
        worker_serialized_size(self, MAX_WORKER_FRAME_BYTES - WORKER_FRAME_ENVELOPE_RESERVE)?;
        match &self.response {
            WorkerResponseOperation::CommitViewFile {
                execution,
                path,
                available,
                reason,
                failure,
            } => {
                execution.validate()?;
                worker_require(execution.command == self.command && commit_view_file_path(path))?;
                if *available {
                    worker_require(reason.is_none() && failure.is_none())
                } else {
                    let reason = reason.ok_or(WorkerRefusal::InvalidEnvelope)?;
                    failure
                        .ok_or(WorkerRefusal::InvalidEnvelope)?
                        .validate(reason)
                }
            }
            WorkerResponseOperation::DeterministicGateResult {
                execution,
                passed: _,
                exit_code: _,
                timed_out: _,
                duration_ms: _,
                output_excerpt,
                reason,
            } => {
                execution.validate()?;
                worker_require(
                    execution.command == self.command
                        && output_excerpt.len() <= MAX_GATE_OUTPUT_BYTES + 256
                        && reason
                            .as_ref()
                            .is_none_or(|r| !r.is_empty() && r.len() <= 512),
                )
            }
            WorkerResponseOperation::CommitViewRejected { reason, failure } => {
                failure.validate(*reason)
            }
            WorkerResponseOperation::CommitViewConserved { prepare_digest } => {
                worker_require(worker_digest(prepare_digest))
            }
            WorkerResponseOperation::WorkspaceRepair { status } => {
                status.request.validate()?;
                worker_require(matches!(
                    status.phase.as_str(),
                    "requested"
                        | "prepared"
                        | "stopped"
                        | "resumed"
                        | "committed"
                        | "publishing"
                        | "published"
                        | "refused"
                ))
            }

            WorkerResponseOperation::Prepared { prepared } => {
                prepared.placement.validate()?;
                worker_require(
                    prepared.placement.matches_worker(&self.worker)
                        && worker_atom(&prepared.token, MAX_WORKER_ATOM_BYTES)
                        && prepared.prepared_at >= 0
                        && prepared.definition.digest == prepared.placement.definition_digest
                        && prepared.child_policy.is_object(),
                )?;
                worker_serialized_size(&prepared.workspace, 64 * 1024)?;
                worker_serialized_size(&prepared.child_policy, 64 * 1024)
            }
            WorkerResponseOperation::ParentProof {
                parent,
                permission_digest,
            } => {
                worker_require(worker_digest(permission_digest))?;
                validate_permissions(parent, parent.source == "provider_turn")
                    .map_err(|_| WorkerRefusal::PermissionsChanged)
            }
            WorkerResponseOperation::ParentSourceProof {
                permission_digest,
                source_error,
            } => worker_require(
                worker_digest(permission_digest)
                    && source_error
                        .as_ref()
                        .is_none_or(|code| !code.is_empty() && code.len() <= 1024),
            ),
            WorkerResponseOperation::ReadyToRelease { ready_at } => worker_require(*ready_at >= 0),
            WorkerResponseOperation::ResultSlotReserved { slot, slot_id } => {
                slot.validate()?;
                worker_require(
                    slot.identity.command == self.command
                        && worker_atom(slot_id, MAX_WORKER_ATOM_BYTES),
                )
            }
            WorkerResponseOperation::Observation { observation } => {
                worker_serialized_size(&observation.workspace, 64 * 1024)?;
                worker_require(
                    observation.observed_at >= 0
                        && observation
                            .workspace
                            .as_ref()
                            .is_none_or(serde_json::Value::is_object)
                        && observation
                            .permission_digest
                            .as_ref()
                            .is_none_or(|digest| worker_digest(digest))
                        && (observation.exit_code.is_none()
                            || observation.phase == WorkerCommandPhase::Terminal),
                )
            }
            WorkerResponseOperation::JournalPage {
                fragments,
                through_seq,
                ..
            } => worker_require(
                fragments.len() <= MAX_WORKER_JOURNAL_FRAGMENTS
                    && through_seq.is_none_or(|s| s <= HUMAN_LINEAGE_MAX_SEQ)
                    && fragments.iter().all(|f| {
                        f.seq <= HUMAN_LINEAGE_MAX_SEQ
                            && f.offset <= HUMAN_LINEAGE_MAX_SEQ
                            && f.bytes.len() <= MAX_ATTACH_FRAGMENT_BYTES
                    }),
            ),
            WorkerResponseOperation::FinalResult { result } => {
                result.validate()?;
                worker_require(
                    result.worker == self.worker && result.identity.command == self.command,
                )
            }
            WorkerResponseOperation::DispositionRecorded { result } => {
                result.validate()?;
                worker_require(result.identity.command == self.command)
            }
            WorkerResponseOperation::WorkspaceRejected { reason, failure } => {
                failure.validate(*reason)
            }
            WorkerResponseOperation::StartRejected { reason, cause } => worker_require(
                *reason == WorkerRefusal::ResourceLimit
                    || *cause == WorkerStartCapacityCause::Unknown,
            ),
            WorkerResponseOperation::Released {}
            | WorkerResponseOperation::Rejected { .. }
            | WorkerResponseOperation::StartFenced {} => Ok(()),
        }
    }
}

/// Messages envoyés par le wrapper vers le daemon.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObservationKind {
    TurnEnded,
    PermissionRequired,
    FileWritten,
    FileCollision,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum ObservationRequest {
    Types {},
    Missed {
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        limit: Option<u32>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        after_seq: Option<u64>,
    },
    Sub {
        event: ObservationKind,
        agent: Option<String>,
        file: Option<String>,
        #[serde(default)]
        once: bool,
        ttl_secs: Option<u64>,
    },
    List {},
    Unsub {
        id: String,
    },
}

/// Session 102 — fils inter-agents. Version fixée par le client, refusée si
/// inconnue ; chaque variante rejette les champs inconnus.
pub const WAKE_CONTRACT_VERSION: u16 = 1;

/// Cible explicite ; self est résolu depuis l'identité authentifiée du daemon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum WakeTarget {
    #[serde(rename = "self")]
    SelfTarget {},
    Agent {
        id: String,
    },
    Thread {
        id: String,
    },
}

/// Les valeurs métier (60 s, heure et jours) sont validées avant admission.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum WakeCadence {
    Once { at: i64 },
    Interval { seconds: u64 },
    At { time: String, weekdays: Vec<u8> },
}

/// Mode de déclenchement d'une sonde déterministe `bridget_wake` (0 jeton LLM tant que muette).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum WakeProbeTrigger {
    /// Réveille uniquement si le code de sortie est non nul, timeout ou erreur d'exécution.
    #[default]
    Nonzero,
    /// Réveille uniquement si l'empreinte de sortie/code change par rapport au passage précédent
    /// (le premier passage sain enregistre silencieusement la ligne de base).
    Change,
    /// Exécute la sonde et joint son résultat à chaque réveil.
    Always,
}

pub const DEFAULT_WAKE_PROBE_TIMEOUT_SECS: u64 = 15;
pub const MAX_WAKE_PROBE_TIMEOUT_SECS: u64 = 60;
pub const DEFAULT_WAKE_WATCH_STALE_SECS: u64 = 600;
pub const MIN_WAKE_WATCH_STALE_SECS: u64 = 60;
pub const MAX_WAKE_WATCH_STALE_SECS: u64 = 86_400;
pub const MIN_WAKE_FALLBACK_SECS: u64 = 300;
pub const MAX_WAKE_FALLBACK_SECS: u64 = 86_400;
pub const MAX_WAKE_WATCH_IDS: usize = 32;
pub const MAX_WAKE_WATCH_PATHS: usize = 16;

fn default_wake_probe_timeout_secs() -> u64 {
    DEFAULT_WAKE_PROBE_TIMEOUT_SECS
}

fn wake_is_false(v: &bool) -> bool {
    !*v
}

/// Sonde déterministe sans shell exécutée par le daemon avant tout réveil LLM.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WakeProbeSpec {
    pub argv: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default = "default_wake_probe_timeout_secs")]
    pub timeout_secs: u64,
    #[serde(default)]
    pub trigger_on: WakeProbeTrigger,
    /// Double détente : délai maximal (s) sans réveil avant un réveil de secours (300..=86400).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_after_secs: Option<u64>,
}

/// Surveillance mécanique native à 0 jeton côté Bridget (missions/graphes SQLite + stat fichiers worker).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct WakeWatchSpec {
    /// Surveiller les missions et graphes actifs du propriétaire sur le maître Bridget.
    #[serde(default, skip_serializing_if = "wake_is_false")]
    pub missions: bool,
    /// Identifiants de tâches Bridget précis à surveiller (optionnel, max 32).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub task_ids: Vec<String>,
    /// Identifiants de graphes Bridget précis à surveiller (optionnel, max 32).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub graph_ids: Vec<String>,
    /// Chemins absolus (fichiers ou dossiers) à surveiller en lecture seule (stat/mtime/taille), sans shell (max 16).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub paths: Vec<String>,
    /// Machine cible pour `paths` (défaut : hôte d'origine du propriétaire, ex. monordinateur).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    /// Seuil d'inactivité (s) sans progression mission/fichier avant réveil pour blocage suspect (défaut 600 s).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stale_after_secs: Option<u64>,
    /// Double détente : délai maximal (s) sans réveil avant un point de secours (300..=86400). Omis = pas de réveil de secours.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_after_secs: Option<u64>,
    /// Si true, réveille dès qu'un fichier/dossier dans `paths` change (marqueur/jalon).
    /// Si false (défaut), les changements de fichiers prouvent que le travail progresse à 0 jeton.
    #[serde(default, skip_serializing_if = "wake_is_false")]
    pub wake_on_path_change: bool,
    /// Annule automatiquement cette programmation à 0 jeton une fois toutes les missions/graphes clos et acquittés.
    #[serde(default, skip_serializing_if = "wake_is_false")]
    pub auto_cancel_when_idle: bool,
    /// Qualifie et tolère les attentes quota automatiques ; distingue les pannes techniques avant effet de bord des échecs métier.
    #[serde(default, skip_serializing_if = "wake_is_false")]
    pub auto_recover_technical: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WakeManagement {
    Pause,
    Resume,
    Permanent,
}

/// Actions fermées : la connexion, jamais un booléen client, donne l'autorité.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum WakeAction {
    Schedule {
        target: WakeTarget,
        cadence: WakeCadence,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        probe: Option<WakeProbeSpec>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        watch: Option<WakeWatchSpec>,
    },
    List {},
    Cancel {
        schedule_id: String,
    },
    /// Modifier sur place cadence, libellé ou surveillance d'une programmation
    /// existante : même `schedule_id`, compteurs et empreintes conservés.
    Update {
        schedule_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cadence: Option<WakeCadence>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        watch: Option<WakeWatchSpec>,
    },
    CliOnce {
        target: String,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        label: Option<String>,
        id: String,
    },
    AdminList {},
    AdminOverview {},
    AdminManage {
        schedule_ids: Vec<String>,
        operation: WakeManagement,
    },
    AdminCancel {
        schedule_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WakeRequest {
    pub version: u16,
    pub request: WakeAction,
}

/// Même projection métier versionnée que ThreadResult, sans enum gratuit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WakeResult {
    pub version: u16,
    pub result: serde_json::Value,
}

pub const THREAD_CONTRACT_VERSION: u16 = 1;

pub const HUMAN_THREAD_VIEW_VERSION: u16 = 1;
pub const HUMAN_THREAD_VIEW_MAX_BYTES: usize = 128 * 1024;
pub const HUMAN_THREAD_WATCH_VERSION: u16 = 1;
pub const HUMAN_THREAD_WATCH_MAX_BYTES: usize = 4096;
pub const HUMAN_THREAD_WATCH_MAX_SEQ: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HumanThreadWatchV1 {
    pub version: u16,
    pub t3_thread_id: String,
    pub project_root: String,
}

fn watch_version<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u16, D::Error> {
    let value = u16::deserialize(d)?;
    if value != HUMAN_THREAD_WATCH_VERSION {
        return Err(serde::de::Error::custom("version de suivi incompatible"));
    }
    Ok(value)
}

fn watch_generation<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let value = String::deserialize(d)?;
    if !uuid::Uuid::parse_str(&value).is_ok_and(|id| id.hyphenated().to_string() == value) {
        return Err(serde::de::Error::custom("génération de suivi invalide"));
    }
    Ok(value)
}

fn watch_seq<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let value = u64::deserialize(d)?;
    if !(1..=HUMAN_THREAD_WATCH_MAX_SEQ).contains(&value) {
        return Err(serde::de::Error::custom("séquence de suivi invalide"));
    }
    Ok(value)
}

fn watch_ready_seq<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let value = u64::deserialize(d)?;
    if value != 0 {
        return Err(serde::de::Error::custom("ready exige seq0"));
    }
    Ok(value)
}

/// JSONL fermé : aucun identifiant de fil, contenu ou texte d'erreur libre.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum HumanThreadWatchEvent {
    Ready {
        #[serde(deserialize_with = "watch_version")]
        version: u16,
        #[serde(deserialize_with = "watch_generation")]
        generation: String,
        #[serde(deserialize_with = "watch_ready_seq")]
        seq: u64,
    },
    Changed {
        #[serde(deserialize_with = "watch_version")]
        version: u16,
        #[serde(deserialize_with = "watch_generation")]
        generation: String,
        #[serde(deserialize_with = "watch_seq")]
        seq: u64,
    },
    Resync {
        #[serde(deserialize_with = "watch_version")]
        version: u16,
        #[serde(deserialize_with = "watch_generation")]
        generation: String,
        #[serde(deserialize_with = "watch_seq")]
        seq: u64,
    },
    Error {
        #[serde(deserialize_with = "watch_version")]
        version: u16,
        code: HumanThreadViewError,
    },
}

impl HumanThreadWatchEvent {
    pub fn error(code: HumanThreadViewError) -> Self {
        Self::Error {
            version: HUMAN_THREAD_WATCH_VERSION,
            code,
        }
    }
}

#[cfg(test)]
mod spec147_watch_contract_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn spec147_members_contract_is_closed_and_capability_exact() {
        let capability: ClientCapability =
            serde_json::from_value(json!("thread_members_v1")).unwrap();
        assert_eq!(
            serde_json::to_value(capability).unwrap(),
            json!("thread_members_v1")
        );
        let action = json!({"action":"add_members","thread_id":"14700000-aaaa-4aaa-8aaa-000000000001","members":["14700000-bbbb-4bbb-8bbb-000000000002"],"operation_id":"14700000-cccc-4ccc-8ccc-000000000003"});
        let decoded: ThreadAction = serde_json::from_value(action.clone()).unwrap();
        assert_eq!(decoded.name(), "add_members");
        assert_eq!(serde_json::to_value(decoded).unwrap(), action);
        for field in ["body", "notify", "owner", "from", "supersedes_seq"] {
            let mut bad = action.clone();
            bad[field] = json!("not allowed");
            assert!(serde_json::from_value::<ThreadAction>(bad).is_err());
        }
        for field in ["thread_id", "members", "operation_id"] {
            let mut bad = action.clone();
            bad.as_object_mut().unwrap().remove(field);
            assert!(serde_json::from_value::<ThreadAction>(bad).is_err());
        }
    }

    #[test]
    fn spec147_watch_capability_and_request_are_available() {
        let capability: ClientCapability =
            serde_json::from_value(json!("human_thread_watch_v1")).unwrap();
        assert_eq!(
            serde_json::to_value(capability).unwrap(),
            json!("human_thread_watch_v1")
        );
        let request = json!({"type":"HumanThreadWatchV1","request":{
            "version":1,"t3_thread_id":"14700000-0000-4000-8000-000000000001",
            "project_root":"/fixture"
        }});
        assert!(serde_json::from_value::<WrapperToDaemon>(request).is_ok());
    }

    #[test]
    fn spec147_watch_signal_is_closed_and_safe_for_javascript() {
        let valid = json!({"type":"HumanThreadWatchEvent","event":{
            "version":1,"generation":"14700000-0000-4000-8000-000000000001",
            "seq":0,"status":"ready"
        }});
        assert!(serde_json::from_value::<DaemonToWrapper>(valid.clone()).is_ok());
        for (field, value) in [
            ("body", json!("secret")),
            ("title", json!("secret")),
            ("members", json!([])),
            ("thread_id", json!("14700000-0000-4000-8000-000000000099")),
        ] {
            let mut invalid = valid.clone();
            invalid["event"][field] = value;
            assert!(serde_json::from_value::<DaemonToWrapper>(invalid).is_err());
        }
        for (field, value) in [
            ("version", json!(2)),
            ("generation", json!("not-a-uuid")),
            ("seq", json!(9_007_199_254_740_992u64)),
            ("seq", json!(1)),
            ("status", json!("unknown")),
        ] {
            let mut invalid = valid.clone();
            invalid["event"][field] = value;
            assert!(serde_json::from_value::<DaemonToWrapper>(invalid).is_err());
        }
        let refusal = json!({"type":"HumanThreadWatchEvent","event":{
            "version":1,"status":"error","code":"binding_unavailable"
        }});
        assert!(serde_json::from_value::<DaemonToWrapper>(refusal.clone()).is_ok());
        let mut invalid = refusal;
        invalid["event"]["detail"] = json!("secret");
        assert!(serde_json::from_value::<DaemonToWrapper>(invalid).is_err());
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HumanThreadViewV1 {
    pub version: u16,
    pub t3_thread_id: String,
    pub project_root: String,
    pub request: HumanThreadViewAction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum HumanThreadViewAction {
    ListRecent {
        #[serde(default)]
        limit: Option<u32>,
        #[serde(default)]
        after: Option<String>,
    },
    HistoryRecent {
        thread_id: String,
        #[serde(default)]
        before_seq: Option<u64>,
        #[serde(default)]
        to_seq: Option<u64>,
        #[serde(default)]
        limit: Option<u32>,
    },
    List {
        #[serde(default)]
        limit: Option<u32>,
        #[serde(default)]
        after_thread_id: Option<String>,
    },
    Show {
        thread_id: String,
    },
    History {
        thread_id: String,
        #[serde(default)]
        from_seq: Option<u64>,
        #[serde(default)]
        to_seq: Option<u64>,
        #[serde(default)]
        limit: Option<u32>,
    },
}

impl HumanThreadViewAction {
    /// O(1) : aucune action récente ne se replie sur le contrat145.
    pub fn required_capability(&self) -> ClientCapability {
        match self {
            Self::ListRecent { .. } | Self::HistoryRecent { .. } => {
                ClientCapability::HumanThreadViewRecentV1
            }
            _ => ClientCapability::HumanThreadViewV1,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HumanThreadMember {
    pub agent_id: String,
    pub name: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HumanThreadState {
    Open,
    Closed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HumanThreadSummary {
    pub thread_id: String,
    pub title: String,
    pub creator_id: String,
    pub state: HumanThreadState,
    pub last_seq: u64,
    pub members: Vec<HumanThreadMember>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HumanRecentThreadSummary {
    pub thread_id: String,
    pub title: String,
    pub creator_id: String,
    pub state: HumanThreadState,
    pub last_seq: u64,
    pub members: Vec<HumanThreadMember>,
    pub last_activity_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HumanThreadNotifyMode {
    None,
    Targets,
    All,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HumanThreadNotify {
    pub mode: HumanThreadNotifyMode,
    pub targets: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HumanThreadEntry {
    pub seq: u64,
    pub message_id: String,
    pub author_id: String,
    pub author_name: Option<String>,
    pub created_at: i64,
    pub body: String,
    pub notify: HumanThreadNotify,
    pub reply_to_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<ThreadEntryKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supersedes_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub superseded_by_seq: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HumanThreadViewError {
    UnsupportedVersion,
    BindingUnavailable,
    ProjectMismatch,
    ThreadUnavailable,
    InvalidRequest,
    StorageUnavailable,
    ResponseTooLarge,
}

impl HumanThreadViewError {
    pub fn detail(self) -> &'static str {
        match self {
            Self::UnsupportedVersion => "Version de consultation incompatible.",
            Self::BindingUnavailable => "Liaison T3 indisponible.",
            Self::ProjectMismatch => "Projet T3 indisponible ou différent.",
            Self::ThreadUnavailable => "Fil indisponible pour cette identité.",
            Self::InvalidRequest => "Requête de consultation invalide.",
            Self::StorageUnavailable => "Stockage indisponible.",
            Self::ResponseTooLarge => "Projection supérieure à la limite de consultation.",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum HumanThreadViewOutcome {
    ListedRecent {
        threads: Vec<HumanRecentThreadSummary>,
        next_after: Option<String>,
    },
    HistoryRecent {
        thread_id: String,
        through_seq: u64,
        snapshot_seq: u64,
        has_more: bool,
        next_before_seq: Option<u64>,
        entries: Vec<HumanThreadEntry>,
    },
    Listed {
        threads: Vec<HumanThreadSummary>,
        next_after: Option<String>,
    },
    Shown {
        thread_id: String,
        title: String,
        creator_id: String,
        state: HumanThreadState,
        created_at: i64,
        closed_at: Option<i64>,
        last_seq: u64,
        members: Vec<HumanThreadMember>,
    },
    History {
        thread_id: String,
        from_seq: u64,
        through_seq: u64,
        snapshot_seq: u64,
        has_more: bool,
        next_from_seq: Option<u64>,
        entries: Vec<HumanThreadEntry>,
    },
    Error {
        code: HumanThreadViewError,
        detail: String,
        retryable: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HumanThreadViewResult {
    pub version: u16,
    pub subject: Option<HumanThreadMember>,
    pub result: HumanThreadViewOutcome,
}

impl HumanThreadViewResult {
    pub fn error(code: HumanThreadViewError) -> Self {
        Self {
            version: HUMAN_THREAD_VIEW_VERSION,
            subject: None,
            result: HumanThreadViewOutcome::Error {
                code,
                detail: code.detail().into(),
                retryable: code == HumanThreadViewError::StorageUnavailable,
            },
        }
    }
}

#[cfg(test)]
mod spec145_protocol_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn spec146_recent_requests_are_closed_and_require_distinct_capability() {
        for action in [
            json!({"action":"list_recent","limit":20,"after":null}),
            json!({"action":"history_recent","thread_id":"14600000-0000-4000-8000-000000000001","before_seq":0,"to_seq":0,"limit":20}),
        ] {
            let parsed = serde_json::from_value::<HumanThreadViewAction>(action.clone()).unwrap();
            assert_eq!(
                parsed.required_capability(),
                ClientCapability::HumanThreadViewRecentV1
            );
            let mut unknown = action;
            unknown["credential"] = json!("forged");
            assert!(serde_json::from_value::<HumanThreadViewAction>(unknown).is_err());
        }
        assert_eq!(
            HumanThreadViewAction::List {
                limit: None,
                after_thread_id: None
            }
            .required_capability(),
            ClientCapability::HumanThreadViewV1
        );
        assert_eq!(
            serde_json::to_value(ClientCapability::HumanThreadViewRecentV1).unwrap(),
            json!("human_thread_view_recent_v1")
        );
    }

    #[test]
    fn spec145_human_request_and_capability_are_closed() {
        let envelope = json!({"type":"HumanThreadViewV1","request":{
            "version":1,"t3_thread_id":"89000000-0000-4000-8000-000000000145",
            "project_root":"/fixture","request":{"action":"list"}
        }});
        assert!(serde_json::from_value::<WrapperToDaemon>(envelope.clone()).is_ok());
        assert!(serde_json::from_str::<ClientCapability>("\"human_thread_view_v1\"").is_ok());
        for action in ["create", "post", "read", "ack", "close"] {
            let mut invalid = envelope.clone();
            invalid["request"]["request"]["action"] = json!(action);
            assert!(serde_json::from_value::<WrapperToDaemon>(invalid).is_err());
        }
        for field in ["agent_id", "credential", "cross_project_reason"] {
            let mut invalid = envelope.clone();
            invalid["request"][field] = json!("forged");
            assert!(serde_json::from_value::<WrapperToDaemon>(invalid).is_err());
        }
        let binding = json!({"type":"T3ThreadBindingFact","version":1,
            "t3_thread_id":"89000000-0000-4000-8000-000000000145"});
        assert!(serde_json::from_value::<WrapperToDaemon>(binding).is_ok());
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThreadRequest {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_optional"
    )]
    pub cross_project_reason: Option<String>,
    pub version: u16,
    pub request: ThreadAction,
}

/// Cibles d'un dépôt : `[]` silence explicite, liste d'UUID, ou `"all"`.
/// Le champ est obligatoire : la discipline de sollicitation n'est jamais
/// laissée au hasard d'une omission.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ThreadNotify {
    All(ThreadNotifyAll),
    Targets(Vec<String>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThreadNotifyAll {
    All,
}

/// Classe déclarée par l'auteur, jamais déduite du texte (session136).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadEntryKind {
    History,
    Action,
    Blocker,
    Decision,
}

impl ThreadEntryKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::History => "history",
            Self::Action => "action",
            Self::Blocker => "blocker",
            Self::Decision => "decision",
        }
    }
}

// Missing conserve le contrat legacy ; null explicite refuse une métadonnée
// invalide au lieu de la dégrader silencieusement en dépôt non classé.
fn deserialize_present_optional<'de, T, D>(deserializer: D) -> Result<Option<T>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum ThreadAction {
    AddMembers {
        thread_id: String,
        members: Vec<String>,
        operation_id: String,
    },
    Create {
        title: String,
        members: Vec<String>,
        operation_id: String,
    },
    List {
        #[serde(default)]
        limit: Option<u32>,
        #[serde(default)]
        after_thread_id: Option<String>,
    },
    Show {
        thread_id: String,
    },
    Post {
        thread_id: String,
        body: String,
        notify: ThreadNotify,
        operation_id: String,
        #[serde(default)]
        reply_to_seq: Option<u64>,
        #[serde(default)]
        ack_receipt: Option<String>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        kind: Option<ThreadEntryKind>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        supersedes_seq: Option<u64>,
    },
    Read {
        thread_id: String,
        #[serde(default)]
        limit: Option<u32>,
    },
    Ack {
        thread_id: String,
        receipt: String,
    },
    CatchUp {
        thread_id: String,
        #[serde(default)]
        to_seq: Option<u64>,
    },
    History {
        thread_id: String,
        #[serde(default)]
        from_seq: Option<u64>,
        #[serde(default)]
        to_seq: Option<u64>,
        #[serde(default)]
        limit: Option<u32>,
    },
    Close {
        thread_id: String,
        operation_id: String,
    },
}

impl ThreadAction {
    pub fn name(&self) -> &'static str {
        match self {
            Self::AddMembers { .. } => "add_members",
            Self::Create { .. } => "create",
            Self::List { .. } => "list",
            Self::Show { .. } => "show",
            Self::Post { .. } => "post",
            Self::Read { .. } => "read",
            Self::Ack { .. } => "ack",
            Self::CatchUp { .. } => "catch_up",
            Self::History { .. } => "history",
            Self::Close { .. } => "close",
        }
    }
}

/// Résultat versionné : `result` porte un discriminant fermé `status`
/// (created/listed/shown/posted/read/history/acknowledged/
/// already_acknowledged/caught_up/already_caught_up/closed/members_added/
/// no_change/error), identique pour CLI et MCP.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThreadResult {
    pub version: u16,
    pub result: serde_json::Value,
}

/// Messages envoyés par le wrapper vers le daemon.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
#[allow(clippy::large_enum_variant)]
pub enum WrapperToDaemon {
    LoopControl {
        request: LoopControlRequest,
    },
    AgentTracking {
        request: crate::agent_tracking::AgentTrackingRequest,
    },
    WorkspaceRepairResult {
        task_id: String,
        status: WorkspaceRepairStatusV1,
    },
    Specialists {
        request: crate::specialists::SpecialistRequest,
    },
    MobileAdministration {
        request: MobileAdministrationRequest,
    },
    MobileOperation {
        request: MobileOperationRequest,
    },
    /// Authentification worker distincte du rôle Service et du Register agent.
    WorkerHello {
        hello: WorkerHello,
    },
    /// Extension négociée163 : Hello v1 reste inchangé pour les pairs anciens.
    WorkerHelloWithCapabilities {
        hello: WorkerHelloWithCapabilities,
    },
    WorkerResponse {
        response: WorkerResponse,
    },
    ProviderCatalogueUpdate {
        update: crate::provider_catalogue::WorkerCatalogueUpdate,
    },
    OriginProofResponse {
        response: OriginProofResponse,
    },
    /// Verdicts groupés, lecture seule et liés à l'époque négociée du worker.
    CandidateProbeResult {
        result: CandidateProbeResult,
    },
    /// Verdicts168, strictement réservés aux workers ayant négocié v2.
    CandidateProbeResultV2 {
        result: CandidateProbeV2Result,
    },
    WakeRequest {
        request: WakeRequest,
    },
    ChildRequest {
        request: ChildProviderRequest,
    },
    ChildRequestAnswered {
        request_id: String,
        applied: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    ChildRequestClosed {
        request_id: String,
        state: ChildRequestClosedState,
    },
    /// Délégation native : le propriétaire est toujours déduit de la connexion.
    UserInput {
        request: serde_json::Value,
    },
    /// Remontee atomique des sondes locales `usage-quotas.json` d'une machine distante
    /// vers le maitre via le socket federe `bridget.sock` (0 jeton LLM, sans alias SSH).
    UsageQuotaCacheMerge {
        payload_json: String,
    },
    /// Lecture rapide du cache `usage-quotas.json` maintenu par le maitre via le
    /// socket federe `bridget.sock` (0 jeton LLM, sans alias SSH ni sonde synchrone).
    UsageQuotaCacheFetch,
    /// Relais ephemere en memoire (0 ecriture disque) permettant a un worker desktop
    /// connecte de transmettre un code OAuth strictement filtre vers une session de
    /// connexion ouverte sur la console distante.
    OAuthClipboardRelay {
        action: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        engine: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        code: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ttl_secs: Option<u64>,
    },
    NativeDelegation {
        request: NativeDelegationRequest,
    },
    /// Preuve privée T3 ; jamais acceptée dans les arguments d'un outil MCP.
    NativeDelegationT3 {
        request: NativeDelegationRequest,
        proof: NativePermissionProof,
    },
    RequestWait {
        request_id: String,
        wait_timeout: u64,
    },
    /// Observation du fournisseur par la connexion primaire de son wrapper.
    NativePermissionFact {
        fact: Option<ProviderPermissions>,
        #[serde(default)]
        request_id: Option<String>,
        #[serde(default)]
        observation_id: Option<String>,

        #[serde(default, skip_serializing_if = "Option::is_none")]
        unavailable_code: Option<String>,
    },
    HumanLineage {
        request: HumanLineageRequest,
    },
    HumanThreadWatchV1 {
        request: HumanThreadWatchV1,
    },
    HumanThreadViewV1 {
        request: HumanThreadViewV1,
    },
    /// Fait éphémère de la connexion T3 primaire après contexte projet.
    T3ThreadBindingFact {
        version: u16,
        t3_thread_id: String,
    },
    CommunicationProjectFact {
        root: String,
        source: CommunicationProjectSource,
        host: String,
        #[serde(default)]
        worktree_root: Option<String>,
    },
    DirectoryScoped {
        scope: CommunicationDirectoryScope,
    },
    /// Lecture seule156, réservée au Client qui négocie QueueListV1.
    QueueList {
        target: String,
    },
    /// Commande159B finale, négociée par QueueEditV1.
    QueueEditRequest {
        request_id: String,
        target: String,
        action: QueueEditAction,
        message_id: String,
        #[serde(default)]
        before_message_id: Option<String>,
    },
    /// Session 102 : opération sur un fil, réservée à une identité attestée.
    ThreadRequest {
        request: ThreadRequest,
    },
    /// Session 102 : versions d'alerte de fil que ce wrapper sait recevoir,
    /// annoncées après `Registered` comme les autres faits de connexion ;
    /// vide = aucune. La sélection est liée à la connexion et disparaît avec elle.
    ThreadNoticeCapability {
        versions: Vec<u16>,
    },
    /// Lacune de faits structurés signalée par le seul producteur primaire.
    ObservationGap {
        /// Zéro : continuité non garantie, quantité inconnue ; positif : pertes comptées.
        dropped: u64,
    },
    /// Capacités réelles du producteur primaire vivant ; vide = indisponible.
    ObservationCapabilities {
        events: Vec<ObservationKind>,
        /// Compréhension du contrôle en lecture, distincte des capacités du pilote.
        /// Absent dans les anciens wrappers : le daemon ne leur envoie aucune trame nouvelle.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        runtime_catalogue: bool,
    },
    ObservationRequest {
        request: ObservationRequest,
    },
    /// Fait minimal tiré du journal vivant par son seul wrapper propriétaire.
    ObservedActivity {
        seq: u64,
        event: ObservationKind,
        file: Option<String>,
    },
    /// Atteste une connexion auxiliaire sans remplacer la route propriétaire.
    RegisterAuxiliary {
        agent_id: String,
        instance_id: String,
        credential: IdentityCredential,
    },
    /// Négocie un rôle avant l'usage d'une connexion persistante.
    RoleHandshake {
        role: ConnectionRole,
    },
    /// Négocie le contrat client public, uniquement après RoleAccepted(Client).
    ClientHello {
        contract_version: u16,
        issuer_scope: String,
        capabilities: Vec<ClientCapability>,
    },
    #[serde(rename = "artifact_read")]
    ArtifactRead {
        request: ArtifactReadRequest,
    },
    /// Publication d'un artefact déjà sérialisé canoniquement. Le daemon
    /// déduit le principal, le projet et le contexte de conversation de la
    /// connexion wrapper observée, jamais de cette charge utile.
    #[serde(rename = "artifact_publish")]
    ArtifactPublish {
        #[serde(rename = "v")]
        contract_version: u8,
        #[serde(with = "base64_bytes")]
        canonical_publication: Vec<u8>,
    },
    /// Négocie le contrat du service compagnon, uniquement après RoleAccepted(Service).
    ServiceHello {
        version: u16,
        service: String,
        issuer_scope: String,
        capabilities: Vec<ServiceCapability>,
    },
    /// Demande locale service compagnon vers Bridget. Elle ne reprend pas le sens inverse
    /// de `ServiceRequest`, qui reste un dépôt Bridget vers le guichet le service compagnon.
    #[serde(rename = "project_registry_request")]
    ProjectRegistryRequest {
        request: ProjectBindRequest,
    },
    /// Lecture ou mutation administrative du registre, toujours sur le même
    /// rôle Service authentifié que l'enregistrement initial.
    #[serde(rename = "project_registry_admin_request")]
    ProjectRegistryAdminRequest {
        request: ProjectAdminRequest,
    },
    /// Déclaration et relève du projet système, surface séparée du registre
    /// standard et admise seulement par le daemon local.
    #[serde(rename = "project_system_request")]
    ProjectSystemRequest {
        request: ProjectSystemRequest,
    },
    /// Lecture ou mutation locale de la ronde par projet.
    #[serde(rename = "project_round_request")]
    ProjectRoundRequest {
        request: ProjectRoundRequest,
    },
    /// Émission interne d'une occurrence déjà filtrée par le registre projet.
    #[serde(rename = "project_round_dispatch")]
    ProjectRoundDispatch {
        request: ProjectRoundDispatchRequest,
    },
    #[serde(rename = "project_profile_request")]
    ProjectProfileRequest {
        request: ProjectProfileRequest,
    },
    /// Commande locale du pilote Docker. L'authentification reste fondée sur
    /// le pair Unix observé par le daemon, jamais sur un champ JSON.
    #[serde(rename = "project_runtime_request")]
    ProjectRuntimeRequest {
        request: ProjectRuntimeRequest,
    },
    /// Handshake obligatoire avant toute inscription via le socket privé d'un
    /// environnement Docker. Il n'est jamais envoyé sur le socket utilisateur.
    #[serde(rename = "runtime_ingress_hello")]
    RuntimeIngressHello {
        hello: RuntimeIngressHandshake,
    },
    // Verification non consommatrice avant lecture locale dun secret process-env.
    #[serde(rename = "runtime_ingress_preflight")]
    RuntimeIngressPreflight {
        hello: RuntimeIngressHandshake,
    },
    /// Ouvre une relève bornée des faits de coordination v2. Le curseur est
    /// opaque pour le consommateur : Bridget seul lui donne un ordre durable.
    #[serde(rename = "coordination_subscribe")]
    CoordinationSubscribe {
        #[serde(rename = "v")]
        version: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_cursor: Option<u64>,
    },
    /// Dépôt durable produit par un wrapper enregistré vers le guichet le service compagnon.
    #[serde(rename = "service_request")]
    ServiceRequest {
        #[serde(rename = "v")]
        version: u16,
        issuer_scope: String,
        request_id: String,
        issued_at: i64,
        from: String,
        to: String,
        operation: ServiceRequestOperation,
        payload: ServiceRequestPayload,
    },
    /// Relève FIFO bornée d'une demande du guichet. T1504 en assure la persistance.
    #[serde(rename = "guichet_claim_next")]
    GuichetClaimNext {
        #[serde(rename = "v")]
        version: u16,
    },
    /// Rejeu strict d'un claim existant, sous son token de lease courant.
    #[serde(rename = "guichet_claim")]
    GuichetClaim {
        #[serde(rename = "v")]
        version: u16,
        issuer_scope: String,
        request_id: String,
        claim_token: String,
    },
    /// Consultation bornée d'une demande du guichet.
    #[serde(rename = "guichet_lookup")]
    GuichetLookup {
        #[serde(rename = "v")]
        version: u16,
        issuer_scope: String,
        request_id: String,
    },
    /// Réponse de service corrélée à un claim. T1504 valide et persiste son canon.
    #[serde(rename = "guichet_reply")]
    GuichetReply {
        #[serde(rename = "v")]
        version: u16,
        issuer_scope: String,
        request_id: String,
        claim_generation: u64,
        claim_token: String,
        response_message_id: String,
        in_reply_to: String,
        outcome: GuichetOutcome,
        payload: GuichetReplyPayload,
    },
    /// Envoi à clé client. T1205 raccorde cette variante au socle durable.
    SendIdempotent {
        message: BridgetMessage,
        message_id: String,
        issued_at: i64,
    },
    /// Lecture d'une issue à l'intérieur de la portée négociée.
    Lookup {
        operation_kind: String,
        idempotency_key: String,
    },
    /// Commande de contrôle corrélée réservée aux clients ayant négocié
    /// `execution_control_v1`.
    ControlExecution {
        command: ExecutionControlCommand,
    },
    /// Le wrapper a traité l'ordre de contrôle. Il ne rapporte pas l'issue du
    /// fournisseur, qui reste publiée comme transition d'exécution.
    ControlExecutionReported {
        issuer_scope: String,
        command_id: String,
        execution_id: String,
        accepted: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        refusal_reason: Option<String>,
    },
    /// Accusé durable de remise envoyé exclusivement par un wrapper.
    DeliverAcked {
        delivery_id: String,
        delivery_generation: u64,
    },
    /// Le wrapper a persisté Seen sans pouvoir confirmer l'injection.
    DeliveryIndeterminate {
        delivery_id: String,
        delivery_generation: u64,
    },
    /// Ordre idempotent de lancement d'un équipier supervisé.
    /// Attend un changement de descendance du wrapper connecté. Le curseur
    /// permet une reprise exacte après déconnexion ; le délai est borné daemon.
    WaitAgentLinks {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_cursor: Option<u64>,
        timeout_ms: u64,
    },
    /// Fait runtime redacted émis par l'enfant. Le daemon déduit le lien et
    /// le parent depuis la connexion, jamais depuis cette trame.
    #[serde(rename = "delegated_runtime_event")]
    DelegatedRuntimeEvent {
        execution_id: String,
        kind: DelegatedRuntimeEventKind,
        code: String,
        reference: String,
    },
    /// Accusé de la remise observée par le wrapper parent.
    #[serde(rename = "delegated_runtime_event_acknowledged")]
    DelegatedRuntimeEventAcknowledged {
        event_id: String,
    },
    SpawnOrder {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        posture: Option<SpawnPosture>,
        agent_type: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project: Option<ProjectReference>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ownership: Option<SpawnOwnership>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent_id: Option<String>,
        cwd: String,
        persistent: bool,
        command_id: String,
        issued_at: i64,
        deadline_at: i64,
    },
    /// Ordre corrélé d'arrêt d'un équipier supervisé.
    StopOrder {
        agent_id: String,
        command_id: String,
    },
    /// Relance corrélée d'un agent géré durablement arrêté.
    RelaunchOrder {
        agent_id: String,
        command_id: String,
    },
    /// Retrait corrélé de la flotte visible, sans purge d'historique.
    DecommissionOrder {
        agent_id: String,
        command_id: String,
    },
    /// Migration explicite d'un agent historique arrêté vers le registre v4.
    AdoptStoppedOrder {
        agent_id: String,
        command_id: String,
    },
    /// Ouvrir un abonnement à la vue d'un équipier.
    Subscribe {
        agent: String,
        window: AttachWindow,
    },
    /// Fermer un abonnement sans fermer la connexion attach.
    Unsubscribe {
        subscription_id: String,
    },
    /// Confirmation du wrapper : le daemon peut alors l'annoncer à la vue.
    Subscribed {
        subscription_id: String,
    },
    /// Fragment binaire d'une ligne JSONL versionnée.
    JournalFragment {
        subscription_id: String,
        seq: u64,
        offset: u64,
        #[serde(rename = "final")]
        final_fragment: bool,
        #[serde(with = "base64_bytes")]
        bytes: Vec<u8>,
    },
    /// Fragment live indépendant des vues ; le daemon le multiplexe vers les
    /// abonnements dont le rejeu est terminé.
    LiveJournalFragment {
        seq: u64,
        offset: u64,
        #[serde(rename = "final")]
        final_fragment: bool,
        #[serde(with = "base64_bytes")]
        bytes: Vec<u8>,
    },
    /// Marque la frontière entre le rejeu et le suivi continu.
    SnapshotCaughtUp {
        subscription_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        through_seq: Option<u64>,
    },
    /// Signale une plage volontairement non rendue par une vue lente.
    Gap {
        subscription_id: String,
        from_seq: u64,
        to_seq: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// Ligne de journal illisible sans séquence exploitable.
    JournalReadError {
        subscription_id: String,
        line: u64,
        offset: u64,
        reason: String,
    },
    /// Termine un abonnement, sans impliquer la fermeture de connexion.
    End {
        subscription_id: String,
        reason: String,
    },
    /// Refus typé produit par le wrapper lors de la préparation d'un relais.
    AttachRejected {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subscription_id: Option<String>,
        reason: AttachRefusal,
    },
    /// S'enregistrer auprès du daemon.
    Register {
        /// Version du contrat d'identité. La version 2 interdit tout nom de
        /// routage historique et évite qu'un wrapper ancien soit admis comme
        /// une nouvelle identité.
        identity_version: u8,
        agent_type: String,
        /// Identifiant opaque créé par Bridget et stable sur les reconnexions.
        agent_id: String,
        #[serde(default)]
        host: Option<String>,
        #[serde(default)]
        transport: Option<String>,
        /// Canal de connexion au daemon (`unix`, `ssh-unix`, ...), distinct
        /// du protocole d'agent porté par la présence. Une omission historique
        /// conserve le dernier fait connu ; `null` l'efface explicitement.
        #[serde(
            default,
            skip_serializing_if = "ChannelReport::is_omitted",
            serialize_with = "serialize_channel_report",
            deserialize_with = "deserialize_channel_report"
        )]
        channel: ChannelReport,
        /// Mode d'attelage réellement emprunté. Son absence représente un
        /// enregistrement historique, jamais un mode à deviner.
        #[serde(default)]
        mode: Option<PresenceMode>,
        /// Localisation interactive connue, au format `session:window.pane`
        /// pour tmux. Elle reste absente lorsqu'elle n'est pas attestée.
        #[serde(default)]
        location: Option<String>,
        #[serde(default)]
        os: Option<String>,
        #[serde(default)]
        /// Instance déclarée avec le nom. Elle réduit les sources d'identité,
        /// mais ne constitue ni une authentification ni une preuve de filiation.
        instance_id: Option<String>,
        /// Regroupement de travail de l'agent : nom du dépôt d'où il a été
        /// lancé, ou domaine choisi explicitement s'il en existe un.
        #[serde(default)]
        domain: Option<String>,
        /// État ACP re-déclaré après chaque reconnexion du wrapper.
        #[serde(default)]
        turn_in_progress: bool,
        /// Attestation périodique de tour ; une absence historique reste fausse.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        turn_attest: bool,
        /// Le porteur peut enfiler un guidage si le tour devient indisponible.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        queue_fallback: bool,
        /// `Some(false)` est envoyé par les wrappers qui connaissent
        /// `JournalReady`. L'absence est réservée à la transition des
        /// wrappers historiques, dont le journal ACP est déjà une garantie du
        /// chemin de lancement ; elle ne doit jamais faire rétrograder une
        /// présence attachable lors d'un redémarrage de daemon.
        #[serde(default)]
        journal_available: Option<bool>,
    },
    /// Fait d'espace disque relevé par le wrapper juste après son
    /// enregistrement. Informatif uniquement : le daemon le projette dans
    /// l'annuaire sans l'utiliser pour accepter, refuser ou arrêter un agent.
    DiskSpace {
        fact: DiskSpaceFact,
    },
    /// Le pilote a ouvert son journal append-only pour cette connexion. Ce
    /// signal distinct du Register évite de déduire attach du mode ACP.
    SentinelStatusRead,
    /// Spec 322 : demande au daemon local (même UID) de recharger `agents.json`
    /// à chaud sans redémarrer `bridget-core` ni interrompre les workers actifs.
    RegistryReload,
    JournalReady {
        /// Preuve locale du wrapper distant, sans exposer l'identifiant moteur.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        session_saved: bool,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        session_resumed: Option<bool>,
        /// Lecture de reçu seulement ; un ancien daemon ignore ce champ.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        receipt_probe: bool,
    },
    /// La session native a démarré dans un terminal qui possède son cycle de
    /// vie. Fait lié à la connexion, à réannoncer après chaque reconnexion.
    /// Ne se déduit ni du protocole fournisseur ni de la présence d'un journal.
    TerminalSessionReady,
    /// Fait fournisseur corrélé à une exécution. Les versions anciennes ne
    /// l'émettent pas, ce qui laisse le contexte explicitement absent.
    ExecutionProviderObserved {
        context: ExecutionProviderContext,
    },
    /// Se désenregistrer.
    Unregister,
    /// Envoyer un message à un autre agent.
    Send(BridgetMessage),
    /// Refus terminal asynchrone d'une livraison déjà acquittée par le daemon.
    DeliveryRejected {
        id: String,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        execution_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        generation: Option<u64>,
    },
    /// Transition dédiée du tour ACP, distincte de l'observation `Runtime`.
    /// Fait runtime corrélé émis par un wrapper managed.
    ///
    /// Le daemon applique cette transition par comparaison état-révision-
    /// génération et ignore donc une sortie tardive ou mal corrélée.
    ExecutionStateChanged {
        transition: ExecutionStateTransition,
    },
    TurnState {
        in_progress: bool,
        /// Le dernier tour a échoué faute de quota : instant de retour publié
        /// par T3. Absent ailleurs, et dès qu'un tour repart.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage_limit_until: Option<i64>,
    },
    /// Annuler une demande suivie appartenant à l'agent courant.
    CancelRequest {
        id: String,
        sender: String,
        reason: Option<String>,
    },
    /// Lister les demandes suivies de l'agent courant.
    ListRequests {
        sender: String,
        limit: u16,
    },
    /// Projeter le ledger détenu par le daemon, pour un client fédéré qui ne
    /// possède pas sa base SQLite locale.
    LedgerProjection {
        scope: LedgerScope,
        limit: u16,
    },
    /// Session 104 : recherche bornée et reprenable dans les échanges de
    /// l'appelant (messages) ou d'un fil dont il est membre. L'identité vient
    /// de la connexion attestée, jamais de la requête.
    #[serde(rename = "ledger_search")]
    LedgerSearch {
        request: LedgerSearchRequest,
    },
    /// Session 104 : relecture exacte d'un message par sa clé (id, target).
    #[serde(rename = "ledger_read")]
    LedgerRead {
        request: LedgerReadRequest,
    },
    /// L'opérateur et le projet sont déterminés par le maître.
    #[serde(rename = "desktop_limits_read")]
    DesktopLimitsRead {
        query: DesktopLimitsQuery,
    },
    /// Réservation et courrier du profil.
    #[serde(rename = "desktop_address")]
    DesktopAddress {
        request: DesktopAddressRequest,
    },
    /// Signal de vie (périodique).
    Heartbeat,
    /// Demander la liste des agents connectés.
    ListAgents,
    /// Extension 089 v1 : aucune mutation de route, de scope ou d'instructions.
    #[serde(rename = "display_name_set")]
    DisplayNameSet {
        request: DisplayNameRequest,
    },
    #[serde(rename = "display_name_resolve")]
    DisplayNameResolve {
        request: DisplayNameRequest,
    },
    /// Demande au daemon ce qu'il atteste de LUI-MÊME : sa machine et sa base.
    ///
    /// Un client fédéré ne peut pas les déduire — il affichait jusqu'ici SES
    /// chemins à côté de chiffres venus d'ici. Message dédié plutôt qu'un champ
    /// de plus sur `ClientWelcome` : aucune construction existante à modifier,
    /// donc aucun fichier tiers touché.
    DaemonIdentityRequest,
    /// Prend les avis « information » encore jamais montrés à l'agent de cette
    /// connexion, pour les joindre à la réponse d'un outil qu'il vient d'appeler.
    /// Chaque avis rendu est marqué montré : il ne revient jamais. Fonction
    /// annoncée `information_notices_v1` ; ne jamais l'envoyer sans elle.
    InformationNoticesTake {
        max_notices: u8,
        max_bytes: u32,
    },
    /// Contrôle humain de session ; ne devient jamais un message au modèle.
    SelectRuntime {
        agent: String,
        selection: RuntimeSelection,
    },
    /// Réponse corrélée au wrapper réellement ciblé, jamais une déclaration libre.
    RuntimeSelectionReported {
        token: String,
        outcome: RuntimeSelectionOutcome,
    },
    RuntimeCatalogueReported {
        token: String,
        outcome: RuntimeCatalogueOutcome,
    },
    /// Rapporter le modèle et le niveau d'effort courants d'un agent.
    ///
    /// `agent` désigne l'agent observé, et non la connexion émettrice : le hook
    /// Claude et `bridget runtime` passent par le client CLI, dont la connexion
    /// est éphémère et distincte de celle de l'agent. Même motif que `Rename`.
    ///
    /// Une observation est atomique : le couple `(model, effort)` remplace en
    /// bloc l'état connu. Un `effort` absent signifie « observé absent » et
    /// efface la valeur précédente — un modèle sans réglage d'effort ne doit
    /// pas hériter de l'effort du modèle précédent.
    Runtime {
        agent: String,
        model: String,
        #[serde(default)]
        effort: Option<String>,
        source: RuntimeSource,
    },
    /// Rapporter le modèle réellement servi, tel qu'annoncé par le flux.
    ///
    /// Ce n'est pas une observation `Runtime` : aucune source fermée n'est
    /// ajoutée. L'absence de ce message n'autorise aucun verdict d'écart.
    /// Le daemon compare au modèle épinglé et n'en tire aucune décision
    /// automatique — affichage et journal seulement.
    ServedModel {
        agent: String,
        model: String,
    },
    /// Rapporter un fait de limite attesté par le pilote d'un agent.
    ///
    /// L'absence de ce message ne permet aucune déduction : une limite inconnue
    /// reste inconnue. Cette observation n'autorise ni refus ni bascule.
    RateLimit {
        agent: String,
        /// Fenêtre opaque du fournisseur, par exemple `five_hour`.
        window: String,
        /// Statut opaque attesté, par exemple `allowed` ou `rejected`.
        status: String,
        /// Instant Unix de retour fourni par le fournisseur, absent si inconnu.
        #[serde(default)]
        resets_at: Option<i64>,
        /// Pourcentage de volume consommé dans la fenêtre, absent si non attesté.
        #[serde(default)]
        used_percent: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        credits: Option<CodexCredits>,
        source: RateLimitSource,
    },
    /// Rapporter une consommation de tour attestée par le pilote.
    ///
    /// Chaque message est un échantillon horodaté côté daemon. L'absence
    /// d'échantillon dans une fenêtre de mission reste « inconnu », jamais zéro.
    Usage {
        agent: String,
        input_tokens: u64,
        /// Corrélation facultative vers l exécution qui a produit l échantillon.
        /// Sans elle, le fait reste consultable par agent mais ne peut pas
        /// alimenter un budget d autonomie.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        execution_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        execution_generation: Option<u64>,
        output_tokens: u64,
        cache_creation_input_tokens: u64,
        cache_read_input_tokens: u64,
        /// Fournisseur choisi par le wrapper au moment de l'échantillon. Les
        /// wrappers historiques ne le transmettent pas : l'absence reste
        /// explicite et ne doit jamais être remplacée par une inférence UI.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider_kind: Option<String>,
        source: UsageSource,
    },
    /// Agréger les échantillons d'usage d'un agent dans une fenêtre fermée.
    /// Réponse : `UsageWindowResult`. Aucun échantillon → `aggregate: None`
    /// (inconnu), jamais un agrégat à zéro inventé.
    UsageWindow {
        agent: String,
        from_secs: i64,
        to_secs: i64,
    },
    /// Remplacer le domaine d'un agent, ou revenir au domaine dérivé.
    ///
    /// `domain: None` signifie « réinitialiser » : le daemon reprend alors le
    /// domaine annoncé à l'enregistrement.
    Domain {
        agent: String,
        #[serde(default)]
        domain: Option<String>,
    },
    /// Rattacher un agent sans projet à un dossier projet vérifié sur son poste.
    ///
    /// Monotone : autorisé uniquement si l'agent n'a aucun projet attesté (ou
    /// idempotent pour le même projet). Ne confère aucun mandat de délégation.
    AttachProject {
        agent: String,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        host: Option<String>,
    },
    /// Déclarer la disponibilité d'un agent.
    ///
    /// `until_secs` est un horodatage Unix jusqu'auquel l'agent refuse d'être
    /// dérangé. `None` lève le statut immédiatement. Représenter une échéance
    /// plutôt qu'un booléen rend l'expiration automatique sans tâche de fond.
    Availability {
        agent: String,
        #[serde(default)]
        until_secs: Option<u64>,
    },
    /// Métadonnées globales : négociation puis acteur humain requis.
    #[serde(rename = "delegation_overview_read")]
    DelegationOverviewRead {
        version: u16,
        state: String,
        limit: u32,
    },
    /// Consultation humaine par l'adresse unique de l'enfant, dans son projet d'origine.
    #[serde(rename = "delegation_contact_read")]
    DelegationContactRead {
        version: u16,
        child: String,
        project_root: String,
        from_seq: u64,
    },
    /// Consultation humaine d'une mission close, liée au dossier d'origine.
    #[serde(rename = "delegation_journal_read")]
    DelegationJournalRead {
        version: u16,
        task_id: String,
        owner: String,
        child: String,
        project_root: String,
        from_seq: u64,
    },
    #[serde(rename = "delegation_halt_set")]
    DelegationHaltSet {
        version: u16,
        command_id: String,
        halted: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        cancel_active: bool,
    },
    #[serde(rename = "delegation_cancel")]
    DelegationCancel {
        version: u16,
        task_id: String,
        request_id: String,
    },
    /// Lire l'état de contrôle du référent (rôle client, SPEC-087).
    #[serde(rename = "control_state_read")]
    ControlStateRead {
        version: u16,
    },
    /// Lire la projection passive du focus publiée par le service compagnon (SPEC-087).
    #[serde(rename = "control_focus_read")]
    ControlFocusRead {
        version: u16,
    },
    /// Relire le journal des mutations de contrôle, du plus récent au plus
    /// ancien.
    #[serde(rename = "control_history")]
    ControlHistory {
        version: u16,
        limit: u32,
    },
    /// Muter l'état de contrôle. Réservé au principal humain ; au moins un
    /// champ non nul, génération attendue obligatoire.
    #[serde(rename = "control_state_set")]
    ControlStateSet {
        version: u16,
        command_id: String,
        expected_generation: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        paused: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        auto_objectives_cap: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        /// SPEC-088 : droits du référent, sous la même génération.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent_posture: Option<AgentPosture>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        auto_reassignment: Option<bool>,
    },
    /// Déposer un item dans la boîte de réception humaine (rôle service).
    #[serde(rename = "human_inbox_deposit")]
    HumanInboxDeposit {
        version: u16,
        dedup_key: String,
        kind: HumanInboxKind,
        subject: HumanInboxSubject,
        context: String,
        options: Vec<String>,
    },
    /// Publier la projection passive du focus. Réservé au service compagnon,
    /// négocié avec la même capacité que la boîte humaine.
    #[serde(rename = "control_focus_publish")]
    ControlFocusPublish {
        version: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        focus: Option<ControlFocusFrame>,
    },
    /// Lister la boîte (principal humain).
    #[serde(rename = "human_inbox_list")]
    HumanInboxList {
        version: u16,
        state: HumanInboxListFilter,
        limit: u32,
    },
    /// Trancher un item (principal humain).
    #[serde(rename = "human_inbox_resolve")]
    HumanInboxResolve {
        version: u16,
        command_id: String,
        item_id: String,
        choice: String,
    },
    /// Relever les décisions non acquittées du producteur (rôle service).
    /// La relève ne modifie rien.
    #[serde(rename = "human_inbox_decisions")]
    HumanInboxDecisions {
        version: u16,
        limit: u32,
    },
    /// Acquitter une décision après l'avoir appliquée durablement.
    #[serde(rename = "human_inbox_ack")]
    HumanInboxAck {
        version: u16,
        decision_id: String,
    },
    /// Fermer un item ouvert dont l'objet source a disparu (rôle service).
    #[serde(rename = "human_inbox_close")]
    HumanInboxClose {
        version: u16,
        item_id: String,
        reason: String,
    },
    /// Coordination des travaux lourds hors poste (Spécification 312).
    #[serde(rename = "heavy_work")]
    HeavyWork {
        request: HeavyWorkRequest,
    },
}

/// Origine d'une observation de runtime. Énumération fermée : une valeur
/// inconnue rend le message indécodable plutôt que d'entrer dans l'annuaire.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum RuntimeSource {
    /// Lu dans le fichier rollout d'un agent Codex.
    #[serde(rename = "codex-rollout")]
    CodexRollout,
    /// Réponse `thread/start` effectivement lue du pilote Codex natif.
    #[serde(rename = "codex-app-server")]
    CodexAppServer,
    /// Rapporté par le hook Stop d'un agent Claude Code.
    #[serde(rename = "claude-hook")]
    ClaudeHook,
    /// Lu de manière périodique dans le transcript JSONL de Claude Code.
    #[serde(rename = "claude-transcript")]
    ClaudeTranscript,
    /// Déclaré explicitement via `bridget runtime`.
    #[serde(rename = "declared")]
    Declared,
}

impl std::fmt::Display for RuntimeSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let label = match self {
            RuntimeSource::CodexRollout => "codex-rollout",
            RuntimeSource::CodexAppServer => "codex-app-server",
            RuntimeSource::ClaudeHook => "claude-hook",
            RuntimeSource::ClaudeTranscript => "claude-transcript",
            RuntimeSource::Declared => "declared",
        };
        f.write_str(label)
    }
}

/// Origine d'une observation de limite. Elle est fermée afin qu'un fournisseur
/// inconnu ne puisse pas se faire passer pour une capacité attestée.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum RateLimitSource {
    /// Fait lu du flux Claude natif : `rate_limit_event` ou code assistant `rate_limit`.
    #[serde(rename = "claude-stream-json")]
    ClaudeStreamJson,
    /// Réponse ou notification `account/rateLimits/*` de Codex app-server.
    #[serde(rename = "codex-app-server")]
    CodexAppServer,
    /// Bloc `rate_limits` du payload StatusLine de Claude Code, relevé par le
    /// hook. Distinct de `claude-stream-json` : ce n'est ni le même canal ni
    /// les mêmes champs — le StatusLine atteste un pourcentage consommé et un
    /// instant de retour, jamais un statut `allowed`/`rejected`. C'est la
    /// seule source de limite pour un Claude interactif, qui n'a pas de flux
    /// natif.
    #[serde(rename = "claude-statusline")]
    ClaudeStatusLine,
}

impl std::fmt::Display for RateLimitSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RateLimitSource::ClaudeStreamJson => f.write_str("claude-stream-json"),
            RateLimitSource::CodexAppServer => f.write_str("codex-app-server"),
            RateLimitSource::ClaudeStatusLine => f.write_str("claude-statusline"),
        }
    }
}

/// Origine d'une observation de consommation. Fermée : un fournisseur inconnu
/// ne peut pas se faire passer pour une capacité attestée.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum UsageSource {
    /// Compteurs lus dans le flux Claude `stream-json` (message.usage / result).
    #[serde(rename = "claude-stream-json")]
    ClaudeStreamJson,
    /// Compteurs lus dans le flux Codex `app-server` (`thread/tokenUsage/updated`).
    #[serde(rename = "codex-app-server")]
    CodexAppServer,
    /// Compteurs lus dans les réponses ACP (`result.usage`).
    #[serde(rename = "acp")]
    Acp,
}

impl std::fmt::Display for UsageSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            UsageSource::ClaudeStreamJson => f.write_str("claude-stream-json"),
            UsageSource::CodexAppServer => f.write_str("codex-app-server"),
            UsageSource::Acp => f.write_str("acp"),
        }
    }
}

/// Compteurs d'un échantillon de tour. `facturable` = in + out + cache_create ;
/// `cache_read` reste hors facturable.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsageTokens {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_creation_input_tokens: u64,
    pub cache_read_input_tokens: u64,
}

impl UsageTokens {
    pub fn facturable_tokens(self) -> u64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_creation_input_tokens)
    }
}

/// Agrégat de consommation sur une fenêtre. `facturable` = in + out +
/// cache_create ; `cache_read` reste séparé (leçon du comparatif).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsageAggregate {
    pub turns: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_creation_input_tokens: u64,
    pub cache_read_input_tokens: u64,
    pub facturable_tokens: u64,
}

/// Messages envoyés par le daemon vers le wrapper.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ResolvedMcpDefinition {
    pub interactive: String,
    pub acp_session: bool,
}

/// Matrice déclarative des capacités réellement promises par un adaptateur.
///
/// Elle est portée par la définition résolue et donc par son digest : une
/// reprise ne relit jamais une sonde volatile du pilote pour décider si elle
/// peut démarrer.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AdapterCapabilities {
    /// Un lecteur antérieur refuse ce champ dans la matrice fermée au lieu
    /// d'ignorer un dossier de compte et de lancer sous le compte principal.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub account_profiles: bool,
    #[serde(default)]
    pub execution_paths: Vec<String>,
    #[serde(default)]
    pub models: BTreeMap<String, ModelCapabilities>,
    /// Faits de fournisseur relevés avant activation. Leur absence garde la
    /// compatibilité de registre mais interdit toute opération qui les exige.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed: Option<ProviderObservation>,
}

impl Default for AdapterCapabilities {
    fn default() -> Self {
        // Les définitions historiques étaient toutes lancées par ACP. Ce seul
        // chemin reste la valeur de migration ; un modèle explicite demeure
        // absent tant qu'il n'est pas réellement déclaré.
        Self {
            account_profiles: false,
            execution_paths: vec!["acp".to_string()],
            models: BTreeMap::new(),
            observed: None,
        }
    }
}

/// Opération effectivement attestée par une version fournisseur.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderOperation {
    Interrupt,
    Steer,
    Resume,
    Fork,
    Approval,
}

/// Baseline versionnée, sans environnement ni contenu utilisateur.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProviderObservation {
    pub binary_path: String,
    pub binary_version: String,
    pub binary_digest: String,
    pub contract_version: String,
    #[serde(default)]
    pub operations: Vec<ProviderOperation>,
}
impl ProviderObservation {
    /// Une capacité absente ou refusée reste indisponible. Cette vérification
    /// commune évite que chaque superviseur interprète la baseline autrement.
    pub fn supports(&self, operation: ProviderOperation) -> bool {
        self.operations.contains(&operation)
    }
}

/// Vue publique réduite d'une baseline fournisseur. Les chemins et empreintes
/// restent dans le registre de lancement: l'UI ne reçoit que la version, le
/// contrat et les opérations effectivement attestées.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderUiProjection {
    pub binary_version: String,
    pub contract_version: String,
    #[serde(default)]
    pub operations: Vec<ProviderOperation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback: Option<String>,
}

/// Capacités opaques déclarées pour un modèle précis, sans substitution.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ModelCapabilities {
    #[serde(default)]
    pub efforts: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub service_tiers: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ResolvedAgentDefinition {
    pub command: String,
    pub args: Vec<String>,
    pub protocol: String,
    pub forbidden_env: Vec<String>,
    /// Noms des variables héritées ; leurs valeurs secrètes ne sont jamais
    /// persistées ni exposées dans la preuve publique.
    pub pass_env: Vec<String>,
    pub permissions: String,
    /// Non-secret profile directory passed to the spawn without serializing its secrets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude_config_dir: Option<String>,
    /// Dossier non secret du compte Codex figé avec la définition.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex_home: Option<String>,
    /// Dossier non secret du profil Google Antigravity (`--gemini-dir`) figé avec la définition.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub antigravity_home: Option<String>,
    pub queue_capacity: usize,
    pub notify_timeout_secs: u64,
    pub mcp: ResolvedMcpDefinition,
    #[serde(default)]
    pub capabilities: AdapterCapabilities,
    /// SHA-256 hexadécimal de tous les paramètres runtime précédents.
    pub digest: String,
}

/// Avis déposé sans réveil, rendu une seule fois à son destinataire.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InformationNoticeV1 {
    pub id: String,
    pub from: String,
    pub sent_at: i64,
    pub body: String,
    /// Vrai quand le texte a été coupé pour tenir dans la réponse.
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum DaemonToWrapper {
    LoopControlResult {
        result: LoopControlOutcome,
    },
    /// Avis « information » montrés pour la première fois, du plus ancien au plus récent.
    InformationNotices {
        notices: Vec<InformationNoticeV1>,
        remaining: u32,
    },
    AgentTrackingResult {
        result: serde_json::Value,
    },
    ProviderCatalogueRefresh {
        worker: WorkerIdentity,
        connection_epoch: String,
        refresh_id: String,
    },
    WorkspaceRepairControl {
        task_id: String,
        status: WorkspaceRepairStatusV1,
    },
    MobileAdministrationResult {
        result: MobileAdministrationResult,
    },
    MobileOperationResult {
        result: serde_json::Value,
    },
    WorkerAccepted {
        accepted: WorkerAccepted,
    },
    /// Extension négociée163 : le sous-ensemble est borné et lié à l'époque.
    WorkerAcceptedWithCapabilities {
        accepted: WorkerAcceptedWithCapabilities,
    },
    WorkerRejected {
        reason: WorkerRefusal,
    },
    /// Sonde de candidats sans Prepare, fournisseur, slot ou worktree.
    CandidateProbe {
        probe: CandidateProbe,
    },
    /// Sonde168 groupée, sans Prepare, fournisseur, slot ni worktree.
    CandidateProbeV2 {
        probe: CandidateProbeV2,
    },
    WorkerRequest {
        request: WorkerRequest,
    },
    OriginProofRequest {
        request: OriginProofRequest,
    },
    WakeResult {
        result: WakeResult,
    },
    /// Projection publique156 bornée à200 par le daemon ; aucune file privée.
    QueueListResult {
        entries: Vec<serde_json::Value>,
        /// null hors fil T3 : la clé reste présente.
        queue_bound: Option<usize>,
    },
    /// Résultat final159B ; refusal garde les codes métier et motifs156.
    QueueEditResult {
        request_id: String,
        state: QueueEditState,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        refusal: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effect: Option<QueueEditEffect>,
    },
    ChildRequestAnswer {
        answer: ChildRequestAnswer,
    },
    ChildRequestCancel {
        request_id: String,
        provider_session: String,
        turn_id: String,
        provider_request_id: ChildProviderRequestId,
    },
    NativePermissionAcknowledged {
        observation_id: String,
        accepted: bool,
    },
    UserInputResult {
        result: serde_json::Value,
    },
    NativeDelegationResult {
        result: serde_json::Value,
    },
    RequestWaitResult {
        state: String,
        timed_out_wait: bool,
        waited_secs: u64,
        reply: Option<serde_json::Value>,
        reply_reason: Option<String>,
    },
    HumanLineageResult {
        result: serde_json::Value,
    },
    HumanLineageWatchEvent {
        event: HumanLineageWatchEvent,
    },
    HumanThreadWatchEvent {
        event: HumanThreadWatchEvent,
    },
    HumanThreadViewResult {
        result: HumanThreadViewResult,
    },
    ProjectContextResult {
        project: Option<CommunicationProject>,
        project_warnings: Vec<ProjectWarning>,
    },
    CommunicationDirectory {
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        mailboxes: Vec<ProfileContact>,
        agents: Vec<ScopedAgentInfo>,
        project: Option<CommunicationProject>,
        project_warnings: Vec<ProjectWarning>,
    },
    /// Session 102 : résultat d'une opération de fil.
    ThreadResult {
        result: ThreadResult,
    },
    ObservationResult {
        result: serde_json::Value,
    },
    #[serde(rename = "runtime_ingress_accepted")]
    RuntimeIngressAccepted {
        project_id: String,
        binding_generation: u64,
        environment_epoch: u64,
    },
    #[serde(rename = "runtime_ingress_rejected")]
    RuntimeIngressRejected {
        reason: RuntimeIngressRefusal,
    },
    /// Le rôle demandé est accepté pour cette connexion.
    RoleAccepted {
        role: ConnectionRole,
    },
    #[serde(rename = "artifact_read_result")]
    ArtifactReadResult {
        version: u8,
        artifact_ref: String,
        version_ref: String,
        outcome: ArtifactReadOutcome,
    },
    /// Issue terminale et attestée d'une publication d'artefact. Les détails
    /// techniques restent volontairement bornés : un appelant reçoit soit le
    /// reçu signé par Bridget, soit un code et un message sûrs à afficher.
    #[serde(rename = "artifact_publication_result")]
    ArtifactPublicationResult {
        #[serde(rename = "v")]
        contract_version: u8,
        replayed: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        receipt_json: Option<Vec<u8>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        refusal_code: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        refusal_message: Option<String>,
    },
    /// Contrat et capacités réellement négociés avec un client public.
    ClientWelcome {
        version: u16,
        #[serde(default = "unknown_build_id")]
        build_id: String,
        horizon_secs: i64,
        issued_at_tolerance_secs: i64,
        capabilities: Vec<ClientCapability>,
    },
    /// Refus motivé de la négociation ou de la matrice client.
    ClientRejected {
        reason: ClientRefusal,
    },
    /// Contrat et capacité réellement négociés avec un service compagnon.
    ServiceWelcome {
        version: u16,
        horizon_secs: i64,
        issued_at_tolerance_secs: i64,
        capabilities: Vec<ServiceCapability>,
    },
    /// Refus motivé de la négociation ou de la matrice de service.
    ServiceRejected {
        reason: ServiceRefusal,
    },
    /// Issue terminale du registre local, corrélée à la commandu service compagnon.
    #[serde(rename = "project_registry_outcome")]
    ProjectRegistryOutcome {
        outcome: ProjectBindOutcome,
    },
    /// Issue corrélée d'une lecture ou mutation administrative du registre.
    #[serde(rename = "project_registry_admin_outcome")]
    ProjectRegistryAdminOutcome {
        outcome: ProjectAdminOutcome,
    },
    #[serde(rename = "project_system_outcome")]
    ProjectSystemOutcome {
        outcome: ProjectSystemOutcome,
    },
    /// Issue locale de la politique de ronde par projet.
    #[serde(rename = "project_round_outcome")]
    ProjectRoundOutcome {
        outcome: ProjectRoundOutcome,
    },
    #[serde(rename = "project_round_dispatch_outcome")]
    ProjectRoundDispatchOutcome {
        outcome: ProjectRoundDispatchOutcome,
    },
    #[serde(rename = "project_profile_outcome")]
    ProjectProfileOutcome {
        outcome: ProjectProfileOutcome,
    },
    /// Issue bornée d'une opération locale d'environnement Docker.
    #[serde(rename = "project_runtime_outcome")]
    ProjectRuntimeOutcome {
        outcome: ProjectRuntimeOutcome,
    },
    /// Issue durable ou calculée d'une opération du guichet.
    #[serde(rename = "guichet_result")]
    GuichetResult {
        #[serde(rename = "v")]
        version: u16,
        issuer_scope: String,
        request_id: String,
        issue: String,
        expires_at: i64,
        /// Charge terminale relue depuis les octets durables du maître. Elle
        /// reste absente tant que l'issue n'est pas terminale.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        payload: Option<GuichetReplyPayload>,
    },
    /// Une seule demande a été relevée sous une lease durable.
    #[serde(rename = "guichet_claimed")]
    GuichetClaimed {
        #[serde(rename = "v")]
        version: u16,
        issuer_scope: String,
        request_id: String,
        #[serde(with = "base64_bytes")]
        canonical_request: Vec<u8>,
        /// Attestation produite par le daemon et persistée hors des octets
        /// canoniques fournis par l'appelant.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        authorization_attestation:
            Option<crate::greffe_authorization::GreffeAuthorizationAttestation>,
        claimed_at: i64,
        claim_generation: u64,
        claim_token: String,
        claim_lease_expires_at: i64,
        expires_at: i64,
    },
    /// Aucun élément FIFO n'est actuellement relevable.
    #[serde(rename = "guichet_empty")]
    GuichetEmpty {
        #[serde(rename = "v")]
        version: u16,
    },
    /// Fait terminal durable, émis exclusivement par Bridget vers le service
    /// le service compagnon après la transition SQLite correspondante.
    #[serde(rename = "request_lifecycle_event")]
    RequestLifecycleEvent {
        #[serde(rename = "v")]
        version: u16,
        issuer_scope: String,
        event_id: String,
        request_id: String,
        state: GuichetLifecycleState,
        observed_at: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        in_reply_to: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        response_message_id: Option<String>,
    },
    /// Fait non terminal de coordination, envoyé seulement aux services ayant
    /// négocié `coordination_events_v1` en plus de `guichet_v1`.
    #[serde(rename = "coordination_event")]
    CoordinationEvent {
        #[serde(rename = "v")]
        version: u16,
        event_id: String,
        request_id: String,
        kind: CoordinationEventKind,
        reminder_message_id: String,
        recipient: String,
        generation: u64,
        observed_at: i64,
        /// Présent seulement sur la relève cursée v2. Le conserver dans
        /// l'événement rend le rejeu exactement vérifiable par le client.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cursor: Option<u64>,
    },
    /// Frontière explicite entre le rejeu cursé et le suivi transport. Avant
    /// cette trame, un consommateur ne peut jamais déclarer l'observation
    /// fraîche.
    #[serde(rename = "coordination_snapshot_caught_up")]
    CoordinationSnapshotCaughtUp {
        #[serde(rename = "v")]
        version: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        through_cursor: Option<u64>,
    },
    /// Un curseur ne peut pas être repris sans trou attesté. Ce n'est pas un
    /// fait métier et il reste visible jusqu'à une nouvelle relève complète.
    #[serde(rename = "coordination_gap")]
    CoordinationGap {
        #[serde(rename = "v")]
        version: u16,
        from_cursor: u64,
        to_cursor: u64,
        reason: String,
    },
    /// Bridget ne peut pas lire la source durable de coordination. Cette
    /// observation est distincte d'une lacune de curseur et ne vaut jamais
    /// fraîcheur implicite.
    #[serde(rename = "coordination_unavailable")]
    CoordinationUnavailable {
        #[serde(rename = "v")]
        version: u16,
        reason: String,
    },
    /// Issue durable ou calculée d'un `SendIdempotent`.
    IdempotencyResult {
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        project_warnings: Vec<ProjectWarning>,
        operation_kind: String,
        idempotency_key: String,
        issue: IdempotencyIssue,
    },
    /// Issue immédiate de la validation Bridget d'une commande de contrôle.
    ControlExecutionResult {
        command_id: String,
        execution_id: String,
        outcome: ExecutionControlOutcome,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        project_warnings: Vec<ProjectWarning>,
    },
    /// Ordre à destination du wrapper qui porte l'exécution ciblée.
    /// Delta de descendance du wrapper demandeur, lu ou réveillé à partir du
    /// journal durable. Une réponse vide indique uniquement le timeout borné.
    AgentLinkEvents {
        events: Vec<AgentLinkEventFrame>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        through_cursor: Option<u64>,
        timed_out: bool,
    },
    /// Fait runtime durable à convertir en notification système non intrusive.
    #[serde(rename = "delegated_runtime_event")]
    DelegatedRuntimeEvent {
        event: DelegatedRuntimeEventFrame,
    },
    ///
    /// Cette trame ne franchit jamais la frontière client publique.
    ControlExecutionDispatch {
        issuer_scope: String,
        command: ExecutionControlCommand,
    },
    SelectRuntime {
        token: String,
        selection: RuntimeSelection,
    },
    ReadRuntimeCatalogue {
        token: String,
    },
    RuntimeSelectionResult {
        outcome: RuntimeSelectionOutcome,
    },
    /// Succès d'un spawn, émis seulement après le `Register` réel.
    SpawnAccepted {
        command_id: String,
        agent_id: String,
        /// `None` n'est toléré que pour le rejeu d'une issue créée avant la
        /// migration du registre résolu ; tout nouveau spawn fournit `Some`.
        definition: Option<ResolvedAgentDefinition>,
    },
    /// Refus terminal et rejouable d'un spawn.
    SpawnRejected {
        command_id: String,
        reason: SpawnRefusal,
    },
    /// Issue synchrone d'un ordre d'arrêt.
    StopResult {
        command_id: String,
        outcome: StopOutcome,
    },
    /// Issue synchrone d'une relance, émise après connexion réelle.
    RelaunchResult {
        command_id: String,
        outcome: RelaunchOutcome,
    },
    /// Issue synchrone d'un décommissionnement.
    DecommissionResult {
        command_id: String,
        outcome: DecommissionOutcome,
    },
    /// Issue synchrone de l'adoption d'un agent historique arrêté.
    AdoptStoppedResult {
        command_id: String,
        outcome: AdoptStoppedOutcome,
    },
    /// Remise aval réservée au wrapper destinataire.
    DeliverIdempotent {
        delivery_id: String,
        recipient_instance_id: String,
        delivery_generation: u64,
        expires_at: i64,
        message: BridgetMessage,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        execution: Option<ExecutionDeliveryContext>,
        /// Fait calculé par le daemon ; absent ne permet aucune injection.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        mid_turn_ok: Option<bool>,
    },
    /// Souscription du daemon vers le wrapper lecteur du journal.
    Subscribe {
        subscription_id: String,
        agent: String,
        window: AttachWindow,
    },
    /// Désabonnement relayé au wrapper.
    Unsubscribe {
        subscription_id: String,
    },
    /// Confirmation d'abonnement envoyée à la vue après acceptation wrapper.
    Subscribed {
        subscription_id: String,
    },
    /// Fragment d'événement relayé à la vue attachée.
    JournalFragment {
        subscription_id: String,
        seq: u64,
        offset: u64,
        #[serde(rename = "final")]
        final_fragment: bool,
        #[serde(with = "base64_bytes")]
        bytes: Vec<u8>,
    },
    /// Le rejeu est terminé ; `through_seq` est absent si la fenêtre est vide.
    SnapshotCaughtUp {
        subscription_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        through_seq: Option<u64>,
    },
    /// Lacune de rendu coalescée, émise avant l'événement suivant conservé.
    Gap {
        subscription_id: String,
        from_seq: u64,
        to_seq: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// Diagnostic relayé quand une ligne n'a pas de séquence à lacuner.
    JournalReadError {
        subscription_id: String,
        line: u64,
        offset: u64,
        reason: String,
    },
    /// Fin motivée d'un abonnement attach.
    End {
        subscription_id: String,
        reason: String,
    },
    /// Refus typé du plan de contrôle attach.
    AttachRejected {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subscription_id: Option<String>,
        reason: AttachRefusal,
        /// Mode attesté qui motive un refus d'attachement. Absent pour les
        /// refus sans agent ou émis par un wrapper qui ne connaît pas la
        /// présence complète.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mode: Option<PresenceMode>,
        /// Localisation interactive attestée, uniquement utile pour le mode
        /// tmux. Elle n'est jamais déduite ni reconstruite côté client.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        location: Option<String>,
    },
    /// Confirmation d'enregistrement avec l'identifiant stable.
    Registered {
        agent_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        credential: Option<IdentityCredential>,
    },
    /// Livrer un message à l'agent.
    Deliver {
        #[serde(flatten)]
        message: BridgetMessage,
        /// Omission : octets historiques à plat, autorisation absente.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        mid_turn_ok: Option<bool>,
    },
    /// Livrer un travail dont l'exécution durable a déjà été admise.
    ///
    /// Les wrappers historiques continuent de recevoir Deliver. Cette
    /// variante n'est utilisée qu'après activation explicite de la double
    /// écriture du plan de contrôle.
    DeliverExecution {
        message: BridgetMessage,
        execution_id: String,
        generation: u64,
        revision: u64,
    },
    /// Retirer un message de la file du transport, sans l'injecter.
    CancelDelivery {
        id: String,
        reason: String,
        /// Aucun interrupt implicite si le fait du daemon est absent.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_optional"
        )]
        interrupt_active: Option<bool>,
    },
    /// Recherche d'une preuve déjà persistée. Ne donne jamais l'ordre
    /// d'injecter, ni celui de transformer Seen en Acked.
    SentinelStatus {
        report: serde_json::Value,
    },
    /// Spec 322 : résultat du rechargement à chaud du registre `agents.json`.
    RegistryReloadResult {
        result: serde_json::Value,
    },
    DeliveryReceiptQuery {
        delivery_id: String,
        recipient_instance_id: String,
        delivery_generation: u64,
    },
    /// Acquittement d'un envoi.
    Ack {
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        project_warnings: Vec<ProjectWarning>,
        id: String,
    },
    /// Refus d'un envoi avec raison.
    Nack {
        id: String,
        reason: String,
    },
    /// Échec terminal différé d'un envoi attach déjà acquitté.
    DeliveryRejected {
        id: String,
        reason: String,
    },
    /// Cet appel est refusé avant tout traitement pendant une activation bornée.
    UpdateInProgress,
    /// Le daemon s'éteint.
    Disconnect,
    /// Réponse à ListAgents.
    AgentList {
        agents: Vec<AgentInfo>,
    },
    #[serde(rename = "display_name_result")]
    DisplayNameResult {
        outcome: DisplayNameOutcome,
    },
    #[serde(rename = "display_name_resolution")]
    DisplayNameResolved {
        outcome: DisplayNameResolution,
    },
    /// Machine, base et instance attestées par le daemon lui-même.
    ///
    /// `instance_id` est renouvelé à chaque démarrage : contrairement à
    /// `build_id`, il distingue deux daemons successifs du même binaire sur le
    /// même hôte et la même base.
    DaemonIdentityReport {
        host: String,
        db_path: String,
        instance_id: String,
        #[serde(default)]
        features: Vec<String>,
    },
    /// Réponse à UsageWindow. `aggregate: None` signifie « aucun échantillon
    /// attesté dans la fenêtre » — le greffe doit rendre « inconnu », pas zéro.
    UsageWindowResult {
        agent: String,
        #[serde(default)]
        aggregate: Option<UsageAggregate>,
    },
    /// État final d'une annulation.
    RequestCancelled {
        id: String,
        state: String,
    },
    /// Liste des demandes suivies accessibles à l'agent courant.
    RequestList {
        requests: Vec<RequestInfo>,
    },
    /// Projection bornée du ledger, indépendante de tout rendu CLI.
    LedgerProjection {
        messages: Vec<LedgerMessage>,
        requests: Vec<RequestInfo>,
    },
    /// Session 104 : page de recherche ou refus typé.
    #[serde(rename = "ledger_search_result")]
    LedgerSearchResult {
        outcome: LedgerSearchOutcomeV1,
    },
    /// Session 104 : fragment relu ou refus typé.
    #[serde(rename = "ledger_read_result")]
    LedgerReadResult {
        outcome: LedgerReadOutcomeV1,
    },
    #[serde(rename = "desktop_inbox_ready")]
    DesktopInboxReady,
    #[serde(rename = "desktop_wake_result")]
    DesktopWakeResult {
        profile: String,
        generation: i64,
        address: String,
        revision: i64,
        schedule: String,
        due: i64,
        status: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
    },
    #[serde(rename = "desktop_inbox_profiles")]
    DesktopInboxProfiles {
        profiles: Vec<String>,
        more: bool,
    },
    #[serde(rename = "desktop_limits_result")]
    DesktopLimitsResult {
        query: DesktopLimitsQuery,
        view: serde_json::Value,
    },
    #[serde(rename = "desktop_address_result")]
    DesktopAddressResult {
        profile: String,
        generation: i64,
        address: String,
        revision: i64,
        archived: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        packet: Option<PersonalPacket>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        confirmed: Option<String>,
    },
    #[serde(rename = "delegation_overview")]
    DelegationOverview {
        halted: bool,
        since: Option<i64>,
        by: Option<String>,
        reason: Option<String>,
        items: Vec<serde_json::Value>,
        total_active: u32,
    },
    #[serde(rename = "delegation_halt_state")]
    DelegationHaltState {
        halted: bool,
        since: Option<i64>,
        by: Option<String>,
        reason: Option<String>,
        generation: u64,
        cancelled: u32,
        replayed: bool,
    },
    #[serde(rename = "delegation_control_rejected")]
    DelegationControlRejected {
        reason: DelegationControlRefusal,
    },
    /// État de contrôle courant (SPEC-087), avec le nombre d'items ouverts de
    /// la boîte humaine : un compte, jamais leur contenu.
    #[serde(rename = "control_state")]
    ControlState {
        state: ControlStateFrame,
        #[serde(default)]
        inbox_open_count: u32,
    },
    #[serde(rename = "control_focus")]
    ControlFocus {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        focus: Option<ControlFocusFrame>,
    },
    #[serde(rename = "control_history")]
    ControlHistory {
        events: Vec<ControlEventFrame>,
    },
    #[serde(rename = "control_state_rejected")]
    ControlStateRejected {
        reason: ControlStateRefusal,
    },
    /// Reçu d'un dépôt dans la boîte : `created` distingue un item neuf d'une
    /// occurrence rattachée à un item déjà ouvert.
    #[serde(rename = "human_inbox_deposited")]
    HumanInboxDeposited {
        item_id: String,
        created: bool,
        occurrences: u32,
    },
    #[serde(rename = "human_inbox")]
    HumanInbox {
        items: Vec<HumanInboxItemFrame>,
        open_count: u32,
    },
    #[serde(rename = "human_inbox_rejected")]
    HumanInboxRejected {
        reason: HumanInboxRefusal,
    },
    #[serde(rename = "human_inbox_decisions_batch")]
    HumanInboxDecisionsBatch {
        decisions: Vec<HumanInboxPendingDecision>,
    },
    #[serde(rename = "human_inbox_acked")]
    HumanInboxAcked {
        decision_id: String,
        acked_at: i64,
    },
    #[serde(rename = "human_inbox_closed")]
    HumanInboxClosed {
        item_id: String,
        closed: bool,
    },
    #[serde(rename = "heavy_work_result")]
    HeavyWorkResult {
        response: HeavyWorkResponse,
    },
}

fn unknown_build_id() -> String {
    "unknown".to_string()
}

/// Sous-ensembles fermés de la projection de lecture du ledger.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum LedgerScope {
    Messages,
    Requests,
    Both,
}

/// État de remise exposé au lecteur du ledger : distinguer « émis » et « vu »
/// sans diluer l'accusé (Seen ≠ Injected ≠ PromptDispatched).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LedgerDeliveryStatus {
    /// Remise encore en `dispatching` — visible, pas encore accusée.
    EnVol,
    /// Remise `acked` — le destinataire a accusé.
    Recu,
    /// Remise passée en quarantaine absorbante.
    Indetermine,
    /// Destinataire purgé : sort connu (orphelin), distinct de l'inconnu.
    Orphelin,
}

impl LedgerDeliveryStatus {
    pub fn from_phase(phase: &str) -> Option<Self> {
        match phase {
            "dispatching" => Some(Self::EnVol),
            "acked" => Some(Self::Recu),
            "indeterminate" => Some(Self::Indetermine),
            "orphaned" => Some(Self::Orphelin),
            _ => None,
        }
    }

    pub fn label_fr(self) -> &'static str {
        match self {
            Self::EnVol => "en vol",
            Self::Recu => "reçu",
            Self::Indetermine => "indéterminé",
            Self::Orphelin => "orphelin",
        }
    }
}

/// Échange stocké par le daemon et exposé aux clients de lecture.
///
/// Plage P31 : `protocol.rs:LedgerMessage` — réservée au lot
/// `fix/ledger-emission-avant-ack` (visibilité ledger ≠ accusé + marqueur
/// de projection `delivery_status`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LedgerMessage {
    pub id: String,
    /// Horodatage d'émission (gravure au ledger), pas d'accusé — ne pas en
    /// déduire un délai de livraison.
    pub ts: i64,
    pub sender: String,
    pub target: String,
    pub body: String,
    /// Absent pour les entrées hors saga idempotente (Send legacy / antérieur).
    /// `en_vol` ⇔ phase SQL `dispatching` ⇔ dépôt CLI « en vol » / in_flight.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_status: Option<LedgerDeliveryStatus>,
}

// ---------------------------------------------------------------------------
// Session 104 — recherche et relecture des échanges
// ---------------------------------------------------------------------------

/// Source d'une recherche 104 : les messages de l'appelant ou un fil 102.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LedgerSearchSource {
    #[default]
    Messages,
    Thread,
}

impl LedgerSearchSource {
    pub fn name(self) -> &'static str {
        match self {
            Self::Messages => "messages",
            Self::Thread => "thread",
        }
    }
}

/// Requête de recherche 104. Aucun champ n'identifie l'appelant, son
/// instance ni un chemin de base : la portée vient de la connexion.
/// Les bornes (query ≤ 256 octets, 1..8 termes, limit 1..50, since ≤ until,
/// UUID canoniques) sont contrôlées par le daemon, pas par serde.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LedgerSearchRequest {
    #[serde(default)]
    pub source: LedgerSearchSource,
    pub query: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    /// Correspondant (source messages seulement).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer: Option<String>,
    /// Bornes Unix inclusives, en secondes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u16>,
    /// Curseur opaque rendu par la page précédente (hex minuscule).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    /// Exigé pour `source = thread`, interdit sinon.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
}

/// Résultat de recherche 104 : un message (clé physique `(id, target)`) ou
/// une entrée de fil (clé `(thread_id, seq)`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LedgerSearchHit {
    Message {
        id: String,
        target: String,
        sender: String,
        ts: i64,
        excerpt: String,
        /// Offset en octets du corps original où commence le premier terme
        /// trouvé (frontière UTF-8) ; à réutiliser tel quel pour `read`.
        match_offset: u64,
        /// SHA-256 hexadécimal du corps entier.
        body_digest: String,
        body_bytes: u64,
    },
    ThreadEntry {
        thread_id: String,
        seq: u64,
        message_id: String,
        author_id: String,
        ts: i64,
        excerpt: String,
        match_offset: u64,
        body_digest: String,
        body_bytes: u64,
    },
}

/// Page de recherche : compteurs locaux à cette page, jamais un total.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LedgerSearchPage {
    pub source: LedgerSearchSource,
    pub hits: Vec<LedgerSearchHit>,
    /// Des candidats restent à explorer ; pas forcément des occurrences.
    pub has_more: bool,
    pub next_cursor: Option<String>,
    /// Candidats autorisés consommés dans cette page, filtres compris.
    pub scanned_count: u32,
    /// Octets de corps réellement examinés.
    pub scanned_bytes: u64,
    pub skipped_oversized: u32,
    /// exhausted | result_limit | scan_budget | byte_budget | response_budget
    pub stop_reason: String,
    /// live_bounded (messages) | immutable_upper_bound (fil)
    pub consistency: String,
    pub notices: Vec<String>,
}

/// Réponse de recherche : succès typé ou refus `{code, reason}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum LedgerSearchOutcomeV1 {
    Ok(LedgerSearchPage),
    Error { code: String, reason: String },
}

/// Relecture d'un message exact : `id` et `target` désignent la clé
/// physique ; `digest` est facultatif seulement à `offset = 0`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LedgerReadRequest {
    pub id: String,
    pub target: String,
    #[serde(default)]
    pub offset: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
}

/// Fragment relu (≤ 16 384 octets UTF-8) et empreinte du corps entier.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LedgerReadFragment {
    pub id: String,
    pub target: String,
    pub sender: String,
    pub ts: i64,
    pub body_bytes: u64,
    pub digest: String,
    pub fragment: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_status: Option<LedgerDeliveryStatus>,
    pub next_offset: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum LedgerReadOutcomeV1 {
    Ok(LedgerReadFragment),
    Error { code: String, reason: String },
}

/// Réglages opaques : aucune substitution ni modification de permissions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuntimeSelection {
    pub model: String,
    pub effort: String,
}
impl RuntimeSelection {
    pub fn valid(&self) -> bool {
        [&self.model, &self.effort].iter().all(|s| {
            !s.is_empty()
                && s.len() <= 128
                && s.chars().all(|c| !c.is_control() && !c.is_whitespace())
        })
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeSelectionRefusal {
    Unsupported,
    InvalidSelection,
    ModelUnavailable,
    EffortUnavailable,
    CatalogueUnavailable,
    TargetUnavailable,
    AttachRequired,
    Busy,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum RuntimeCatalogueOutcome {
    Observed {
        models: Vec<crate::provider_catalogue::CatalogueModel>,
    },
    Refused {
        reason: RuntimeSelectionRefusal,
    },
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum RuntimeSelectionOutcome {
    /// Réglage accepté par le fil natif pour ses prochains tours, PAS une inférence attestée.
    Selected {
        selection: RuntimeSelection,
    },
    Refused {
        reason: RuntimeSelectionRefusal,
    },
    OutcomeUnknown {},
}

impl WrapperToDaemon {
    /// Vérifie la matrice fermée d'une connexion déjà négociée comme attach.
    /// Le handshake est volontairement exclu : il n'est admis qu'avant que le
    /// daemon n'enregistre le rôle de la connexion.
    pub fn attach_refusal(&self) -> Option<AttachRefusal> {
        match self {
            Self::Subscribe { .. }
            | Self::Unsubscribe { .. }
            | Self::Heartbeat
            | Self::SelectRuntime { .. }
            | Self::DirectoryScoped { .. }
            | Self::ListAgents => None,
            Self::Send(message) if !message.reply => None,
            Self::Send(_) => Some(AttachRefusal::ReplyNotAllowed),
            _ => Some(AttachRefusal::MessageOutsideAttachRole),
        }
    }
}

impl DaemonToWrapper {
    /// Vérifie la matrice de réception du client attach. Le daemon l'emploiera
    /// lors du fan-out : les livraisons réservées au wrapper ne traversent pas
    /// la frontière de rôle.
    pub fn allowed_for_attach(&self) -> bool {
        matches!(
            self,
            Self::RoleAccepted {
                role: ConnectionRole::Attach
            } | Self::Subscribed { .. }
                | Self::JournalFragment { .. }
                | Self::SnapshotCaughtUp { .. }
                | Self::Gap { .. }
                | Self::JournalReadError { .. }
                | Self::End { .. }
                | Self::AttachRejected { .. }
                | Self::AgentList { .. }
                | Self::RuntimeSelectionResult { .. }
                | Self::Ack { .. }
                | Self::Nack { .. }
                | Self::DeliveryRejected { .. }
        )
    }
}

/// Sérialise un message en ligne JSON (newline-delimited JSON).
pub fn encode<T: Serialize>(msg: &T) -> Result<String, serde_json::Error> {
    serde_json::to_string(msg)
}

/// Désérialise une ligne JSON.
pub fn decode<T: for<'de> Deserialize<'de>>(line: &str) -> Result<T, serde_json::Error> {
    serde_json::from_str(line)
}

/// Espace libre attesté par le wrapper qui travaille sur ce volume.
///
/// C'est une photographie locale, pas une consigne de ramassage. Elle sert à
/// voir quel disque est réellement sollicité avant toute décision humaine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiskSpaceFact {
    pub volume: String,
    pub free_bytes: u64,
    pub observed_at_unix: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommunicationProject {
    pub host: String,
    pub root: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommunicationProjectSource {
    Git,
    T3,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommunicationDirectoryScope {
    SameProject,
    Global,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectRelation {
    Same,
    Other,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectWarning {
    pub code: String,
    pub sender_project: Option<CommunicationProject>,
    pub recipient_project: Option<CommunicationProject>,
    pub recipient: String,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScopedAgentInfo {
    #[serde(flatten)]
    pub agent: AgentInfo,
    pub communication_project: Option<CommunicationProject>,
    pub project_relation: ProjectRelation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tracking: Option<crate::agent_tracking::AgentTrackingView>,
}

/// Information sur un agent connecté.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(from = "AgentInfoWire")]
pub struct AgentInfo {
    /// Identifiant opaque utilisé pour les opérations techniques.
    pub agent_id: String,
    /// Nom humain projeté par le daemon. Les clients ne reconstruisent jamais cette valeur.
    pub display_name: String,
    pub agent_type: String,
    pub connection_id: String,
    pub host: String,
    /// Protocole d'agent réellement utilisé (`tmux`, `acp`,
    /// `codex_app_server`, `claude_stream_json`, ...).
    pub transport: String,
    /// Canal de connexion au daemon. Absent lorsqu'aucun wrapper ne l'a
    /// attesté ; il n'est jamais déduit du type d'agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    /// Mode d'attelage attesté. `None` représente une présence historique
    /// dont le mode n'a jamais été annoncé.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<PresenceMode>,
    /// Localisation interactive la plus précise attestée, jamais reconstruite.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
    #[serde(default = "unknown_os")]
    pub os: String,
    pub state: String,
    pub last_seen_secs: u64,
    pub reconnect_count: u32,
    /// Regroupement de travail, `None` si indéterminable.
    #[serde(default)]
    pub domain: Option<String>,
    /// Modèle courant, `None` tant qu'aucune observation n'a eu lieu.
    #[serde(default)]
    pub model: Option<String>,
    /// Niveau d'effort courant. `None` couvre deux cas indiscernables pour un
    /// lecteur : jamais observé, ou observé absent (modèle sans réglage
    /// d'effort). Les deux s'affichent de la même façon.
    #[serde(default)]
    pub effort: Option<String>,
    /// Faits de limite par fenêtre attestée. Vide = aucune observation.
    /// Chaque entrée est indépendante : un fait `five_hour` n'efface pas
    /// un fait `seven_day` déjà présent. Informational seulement.
    #[serde(default)]
    pub rate_limits: Vec<RateLimitFact>,
    /// Écart entre le modèle épinglé de la définition et le modèle attesté
    /// par le flux. Absent si le flux est muet ou si les deux étiquettes
    /// coïncident. Informational seulement : aucun refus ni bascule.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_mismatch: Option<ModelMismatchFact>,
    /// Dernier espace libre attesté par cette machine. Informatif seulement.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_space: Option<DiskSpaceFact>,
    /// L'agent survit-il au redémarrage du service ? `None` quand aucune
    /// entrée de flotte ne l'atteste — un agent lancé hors `bridget spawn`
    /// n'est pas drainé, la question ne se pose pas pour lui. Toujours
    /// sérialisé, `null` compris : une ronde doit pouvoir distinguer
    /// « indéterminable » d'un daemon trop ancien pour publier le champ.
    #[serde(default)]
    pub persistent: Option<bool>,
    /// Baseline fournisseur réduite, absente tant qu'elle n'est pas attestée.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<ProviderUiProjection>,
    /// Projection durable de l'exécution en cours, absente tant que la bascule
    /// de double écriture n'est pas activée pour l'agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution: Option<ExecutionUiProjection>,
    /// Relation durable entre cet agent, son parent et son mandat. Absente pour
    /// les agents qui ne proviennent pas d'un spawn propriétaire Bridget.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_link: Option<AgentLinkUiProjection>,
}

/// Forme fil de lecture : accepte l'ancien champ mono-fenêtre `rate_limit`
/// et le nouveau `rate_limits`. Un fait ancien devient un Vec d'un élément
/// sans inventer de fenêtre.
#[derive(Debug, Deserialize)]
struct AgentInfoWire {
    agent_id: String,
    display_name: String,
    agent_type: String,
    connection_id: String,
    host: String,
    transport: String,
    #[serde(default)]
    channel: Option<String>,
    #[serde(default)]
    mode: Option<PresenceMode>,
    #[serde(default)]
    location: Option<String>,
    #[serde(default = "unknown_os")]
    os: String,
    state: String,
    last_seen_secs: u64,
    reconnect_count: u32,
    #[serde(default)]
    domain: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    rate_limits: Vec<RateLimitFact>,
    /// Ancien instantané unique. Lu uniquement si `rate_limits` est vide.
    #[serde(default)]
    rate_limit: Option<RateLimitFact>,
    #[serde(default)]
    agent_link: Option<AgentLinkUiProjection>,
    #[serde(default)]
    model_mismatch: Option<ModelMismatchFact>,
    #[serde(default)]
    execution: Option<ExecutionUiProjection>,
    #[serde(default)]
    disk_space: Option<DiskSpaceFact>,
    #[serde(default)]
    persistent: Option<bool>,
    #[serde(default)]
    provider: Option<ProviderUiProjection>,
}

impl From<AgentInfoWire> for AgentInfo {
    fn from(wire: AgentInfoWire) -> Self {
        let rate_limits = if !wire.rate_limits.is_empty() {
            wire.rate_limits
        } else {
            wire.rate_limit.into_iter().collect()
        };
        Self {
            agent_id: wire.agent_id,
            display_name: wire.display_name,
            agent_type: wire.agent_type,
            connection_id: wire.connection_id,
            host: wire.host,
            transport: wire.transport,
            channel: wire.channel,
            mode: wire.mode,
            location: wire.location,
            os: wire.os,
            state: wire.state,
            last_seen_secs: wire.last_seen_secs,
            reconnect_count: wire.reconnect_count,
            execution: wire.execution,
            domain: wire.domain,
            agent_link: wire.agent_link,
            model: wire.model,
            effort: wire.effort,
            rate_limits,
            model_mismatch: wire.model_mismatch,
            disk_space: wire.disk_space,
            persistent: wire.persistent,
            provider: wire.provider,
        }
    }
}
/// Vue compacte d'une exécution durable pour l'annuaire public.
/// Les absences restent des absences attestées : aucune activité fournisseur ne
/// se déduit de la seule présence réseau.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExecutionUiProjection {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress_age_secs: Option<u64>,
    #[serde(default)]
    pub queue_depth: u64,
    /// Mode native, forked ou reconstructed, absent sans ascendance attestée.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuation_mode: Option<String>,
}

/// Projection publique d'un lien d'agent. Elle rend visibles l'ascendance et
/// le mandat sans déduire un état métier depuis la présence du processus.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentLinkUiProjection {
    pub link_id: String,
    pub parent_instance_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_execution_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub objective_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation_id: Option<String>,
    /// Référence projet reçue à l'admission du spawn. Le domaine historique
    /// reste volontairement un champ distinct de l'annuaire.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<ProjectReference>,
    pub role: String,
    pub agent_path: String,
    pub state: String,
    /// Descendants directs dont le lien propriétaire reste ouvert.
    pub direct_descendants: u64,
    /// Descendants ouverts à toute profondeur, sans inférer de coût ou d'état.
    pub descendants: u64,
}

/// Fait de limite exposé dans l'annuaire. Les chaînes fournisseur restent
/// opaques ; `resets_at` ou `used_percent` manquants restent absents, jamais
/// inventés.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RateLimitFact {
    pub window: String,
    pub status: String,
    #[serde(default)]
    pub resets_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_percent: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credits: Option<CodexCredits>,
}

/// Capacité payante attestée. Le solde opaque ne décide jamais une admission.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodexCredits {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_credits: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unlimited: Option<bool>,
    pub spend_control_reached: bool,
}

impl CodexCredits {
    pub fn usable(&self) -> bool {
        !self.spend_control_reached
            && self.has_credits.is_some()
            && self.unlimited.is_some()
            && (self.has_credits == Some(true) || self.unlimited == Some(true))
    }
}

/// Écart attesté entre le modèle demandé et le modèle réellement servi.
/// Les deux chaînes restent opaques : aucune aliasisation n'est inventée.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelMismatchFact {
    pub pinned: String,
    pub served: String,
}

impl ModelMismatchFact {
    /// Produit un écart seulement si les deux étiquettes sont présentes et
    /// distinctes. Un flux muet ou un épinglage absent ne produit rien.
    pub fn observe(pinned: Option<&str>, served: Option<&str>) -> Option<Self> {
        match (pinned, served) {
            (Some(pinned), Some(served)) if pinned != served => Some(Self {
                pinned: pinned.to_string(),
                served: served.to_string(),
            }),
            _ => None,
        }
    }
}

fn unknown_os() -> String {
    "inconnu".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RequestInfo {
    pub id: String,
    pub sender: String,
    pub target: String,
    pub state: String,
    pub created_at: i64,
    pub deadline_at: i64,
    pub cancel_reason: Option<String>,
    #[serde(default)]
    pub deferred_reminder_level: Option<u8>,
    #[serde(default)]
    pub deferred_reminder_at: Option<i64>,
}

#[cfg(test)]
#[path = "protocol_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "protocol_control_and_inbox_contract_tests.rs"]
mod control_and_inbox_contract_tests;

#[cfg(test)]
mod spec102_thread_contract_tests {
    use super::{
        DaemonToWrapper, THREAD_CONTRACT_VERSION, ThreadAction, ThreadNotify, ThreadNotifyAll,
        ThreadRequest, ThreadResult, WrapperToDaemon, decode, encode,
    };

    fn action(json: &str) -> Result<ThreadAction, serde_json::Error> {
        serde_json::from_str(json)
    }

    #[test]
    fn spec102_v33_huit_actions_fermees_et_champs_inconnus_refuses() {
        let create =
            action(r#"{"action":"create","title":"T","members":["a","b"],"operation_id":"op"}"#)
                .unwrap();
        assert_eq!(create.name(), "create");
        assert_eq!(action(r#"{"action":"list"}"#).unwrap().name(), "list");
        assert_eq!(
            action(r#"{"action":"show","thread_id":"t"}"#)
                .unwrap()
                .name(),
            "show"
        );
        assert_eq!(
            action(r#"{"action":"read","thread_id":"t","limit":5}"#)
                .unwrap()
                .name(),
            "read"
        );
        assert_eq!(
            action(r#"{"action":"ack","thread_id":"t","receipt":"r"}"#)
                .unwrap()
                .name(),
            "ack"
        );
        assert_eq!(
            action(r#"{"action":"history","thread_id":"t","from_seq":1,"to_seq":9}"#)
                .unwrap()
                .name(),
            "history"
        );
        assert_eq!(
            action(r#"{"action":"close","thread_id":"t","operation_id":"op"}"#)
                .unwrap()
                .name(),
            "close"
        );
        let post = action(
            r#"{"action":"post","thread_id":"t","body":"b","notify":[],"operation_id":"op"}"#,
        )
        .unwrap();
        assert!(
            matches!(post, ThreadAction::Post { notify: ThreadNotify::Targets(ref t), .. } if t.is_empty())
        );
        // Champ inconnu, action inconnue, notify manquant, paramètre d'acteur : refusés avant toute mutation.
        assert!(action(r#"{"action":"read","thread_id":"t","actor":"x"}"#).is_err());
        assert!(action(r#"{"action":"summary","thread_id":"t"}"#).is_err());
        assert!(
            action(r#"{"action":"post","thread_id":"t","body":"b","operation_id":"op"}"#).is_err()
        );
        assert!(action(r#"{"action":"post","thread_id":"t","body":"b","notify":"everyone","operation_id":"op"}"#).is_err());
    }

    #[test]
    fn spec136_post_metadata_is_closed_and_legacy_wire_unchanged() {
        let legacy =
            r#"{"action":"post","thread_id":"t","body":"b","notify":[],"operation_id":"op"}"#;
        let value = serde_json::to_value(action(legacy).unwrap()).unwrap();
        assert!(value.get("kind").is_none());
        assert!(value.get("supersedes_seq").is_none());
        for kind in ["history", "action", "blocker", "decision"] {
            let mut typed = value.clone();
            typed["kind"] = serde_json::json!(kind);
            let parsed: ThreadAction = serde_json::from_value(typed).unwrap();
            assert_eq!(serde_json::to_value(parsed).unwrap()["kind"], kind);
        }
        for invalid in [
            serde_json::json!({"kind":null}),
            serde_json::json!({"kind":"typo"}),
            serde_json::json!({"supersedes_seq":null}),
            serde_json::json!({"supersedes_seq":-1}),
        ] {
            let mut typed = value.clone();
            typed
                .as_object_mut()
                .unwrap()
                .extend(invalid.as_object().unwrap().clone());
            assert!(serde_json::from_value::<ThreadAction>(typed).is_err());
        }
    }

    #[test]
    fn spec102_v05_notify_all_est_une_chaine_explicite() {
        let all = action(
            r#"{"action":"post","thread_id":"t","body":"b","notify":"all","operation_id":"op"}"#,
        )
        .unwrap();
        assert!(matches!(
            all,
            ThreadAction::Post {
                notify: ThreadNotify::All(ThreadNotifyAll::All),
                ..
            }
        ));
        let targets = action(r#"{"action":"post","thread_id":"t","body":"@all","notify":["b","b"],"operation_id":"op"}"#).unwrap();
        assert!(
            matches!(targets, ThreadAction::Post { notify: ThreadNotify::Targets(ref t), .. } if t.len() == 2)
        );
        assert_eq!(
            serde_json::to_value(ThreadNotify::All(ThreadNotifyAll::All)).unwrap(),
            "all"
        );
    }

    #[test]
    fn spec102_v22_enveloppe_versionnee_et_variantes_de_protocole() {
        let request = ThreadRequest {
            cross_project_reason: None,
            version: THREAD_CONTRACT_VERSION,
            request: ThreadAction::Show {
                thread_id: "t".into(),
            },
        };
        let wire = encode(&WrapperToDaemon::ThreadRequest {
            request: request.clone(),
        })
        .unwrap();
        assert!(wire.contains(r#""type":"ThreadRequest""#));
        assert!(matches!(
            decode::<WrapperToDaemon>(&wire).unwrap(),
            WrapperToDaemon::ThreadRequest { request: decoded } if decoded == request
        ));
        assert!(
            serde_json::from_str::<ThreadRequest>(
                r#"{"version":1,"request":{"action":"show","thread_id":"t"},"actor":"x"}"#
            )
            .is_err()
        );
        let result = DaemonToWrapper::ThreadResult {
            result: ThreadResult {
                version: 1,
                result: serde_json::json!({"status":"error","code":"thread_unavailable"}),
            },
        };
        let wire = encode(&result).unwrap();
        assert!(matches!(
            decode::<DaemonToWrapper>(&wire).unwrap(),
            DaemonToWrapper::ThreadResult { result } if result.result["status"] == "error"
        ));
    }

    #[test]
    fn spec102_v27_capacite_d_alerte_annoncee_apres_enregistrement() {
        // Ancien wrapper : aucune annonce, donc aucune alerte ; le daemon ancien
        // qui ignorerait la variante ne casse pas la sérialisation des DM.
        let announced =
            encode(&WrapperToDaemon::ThreadNoticeCapability { versions: vec![1] }).unwrap();
        assert!(matches!(
            decode::<WrapperToDaemon>(&announced).unwrap(),
            WrapperToDaemon::ThreadNoticeCapability { versions } if versions == vec![1]
        ));
        let legacy_register = r#"{"type":"Register","identity_version":2,"agent_type":"codex","agent_id":"10200000-0000-4000-8000-000000000001"}"#;
        assert!(matches!(
            decode::<WrapperToDaemon>(legacy_register).unwrap(),
            WrapperToDaemon::Register { .. }
        ));
        let legacy_registered = r#"{"type":"Registered","agent_id":"a"}"#;
        assert!(matches!(
            decode::<DaemonToWrapper>(legacy_registered).unwrap(),
            DaemonToWrapper::Registered { .. }
        ));
        assert!(
            WrapperToDaemon::ThreadRequest {
                request: ThreadRequest {
                    cross_project_reason: None,
                    version: 1,
                    request: ThreadAction::List {
                        limit: None,
                        after_thread_id: None
                    }
                }
            }
            .attach_refusal()
            .is_some(),
            "le rôle attach ne peut pas manipuler les fils"
        );
    }
}

#[cfg(test)]
#[path = "protocol_spec104_search_contract_tests.rs"]
mod spec104_search_contract_tests;

#[cfg(test)]
mod wake158b_protocol_tests {
    use super::*;
    use serde_json::json;

    #[test]
    #[allow(non_snake_case)] // nom des filtres documentés de la recette 158B/159
    fn wake158B_protocol_objets_fermes() {
        let schedule = json!({"version":1,"request":{"action":"schedule","target":{"kind":"self"},"cadence":{"kind":"interval","seconds":60}}});
        let parsed: WakeRequest = serde_json::from_value(schedule.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), schedule);
        for target in [
            json!({"kind":"agent","id":"15800000-0000-4000-8000-000000000001"}),
            json!({"kind":"thread","id":"15800000-0000-4000-8000-000000000002"}),
        ] {
            let mut value = schedule.clone();
            value["request"]["target"] = target;
            assert!(serde_json::from_value::<WakeRequest>(value).is_ok());
        }
        let mut at = schedule.clone();
        at["request"]["cadence"] = json!({"kind":"at","time":"09:00","weekdays":[1,2,3,4,5]});
        assert!(serde_json::from_value::<WakeRequest>(at).is_ok());
        for field in ["owner", "from", "issued_at", "scope", "human"] {
            let mut invalid = schedule.clone();
            invalid["request"][field] = json!("forged");
            assert!(
                serde_json::from_value::<WakeRequest>(invalid).is_err(),
                "{field}"
            );
        }
        for target in [
            json!({"kind":"self","owner":"forged"}),
            json!({"kind":"agent","id":1}),
            json!({"kind":"other"}),
        ] {
            let mut invalid = schedule.clone();
            invalid["request"]["target"] = target;
            assert!(serde_json::from_value::<WakeRequest>(invalid).is_err());
        }
        for cadence in [
            json!({"kind":"interval","seconds":"60"}),
            json!({"kind":"interval","seconds":60,"owner":"forged"}),
            json!({"kind":"at","time":"09:00","weekdays":null}),
        ] {
            let mut invalid = schedule.clone();
            invalid["request"]["cadence"] = cadence;
            assert!(serde_json::from_value::<WakeRequest>(invalid).is_err());
        }
        let mut null = schedule;
        null["request"]["label"] = serde_json::Value::Null;
        assert!(serde_json::from_value::<WakeRequest>(null).is_err());
        for request in [
            json!({"action":"list","owner":"forged"}),
            json!({"action":"admin_list","human":true}),
            json!({"action":"cli_once","target":"known","id":"k","issued_at":1}),
        ] {
            assert!(serde_json::from_value::<WakeAction>(request).is_err());
        }
        let missed = json!({"action":"missed","limit":64,"after_seq":123});
        assert!(matches!(
            serde_json::from_value::<ObservationRequest>(missed).unwrap(),
            ObservationRequest::Missed {
                limit: Some(64),
                after_seq: Some(123)
            }
        ));
        assert!(
            serde_json::from_value::<ObservationRequest>(
                json!({"action":"missed","owner":"forged"})
            )
            .is_err()
        );
    }

    #[test]
    #[allow(non_snake_case)] // nom des filtres documentés de la recette 158B/159
    fn wake158B_protocol_legacy_octets_preserves() {
        assert_eq!(
            serde_json::to_string(&ObservationRequest::Types {}).unwrap(),
            "{\"action\":\"types\"}"
        );
        let request = WakeRequest {
            version: WAKE_CONTRACT_VERSION,
            request: WakeAction::List {},
        };
        let wire = encode(&WrapperToDaemon::WakeRequest { request }).unwrap();
        assert!(matches!(
            decode::<WrapperToDaemon>(&wire).unwrap(),
            WrapperToDaemon::WakeRequest {
                request: WakeRequest {
                    version: 1,
                    request: WakeAction::List {}
                }
            }
        ));
        let result = WakeResult {
            version: 1,
            result: json!({"status":"listed","schedules":[]}),
        };
        let wire = encode(&DaemonToWrapper::WakeResult { result }).unwrap();
        let parsed = decode::<DaemonToWrapper>(&wire).unwrap();
        assert!(!parsed.allowed_for_attach());
    }
}

#[cfg(test)]
mod routing168_protocol_tests {
    use super::*;

    #[test]
    fn routing172_result_slot_deadline_wire_preserves_legacy() {
        let command = WorkerCommandIdentity {
            command_id: "command".into(),
            task_id: "task".into(),
            instance_id: "instance".into(),
            generation: 1,
        };
        let slot = WorkerResultSlot {
            identity: WorkerResultIdentity {
                command: command.clone(),
                mission_id: "mission".into(),
                round: 1,
                execution_id: "execution".into(),
                execution_generation: 1,
            },
            admission_digest: "c".repeat(64),
        };
        let legacy = WorkerRequest {
            version: REMOTE_WORKER_VERSION,
            correlation_id: "correlation".into(),
            connection_epoch: "epoch".into(),
            worker: WorkerIdentity {
                machine_id: "cartae".into(),
                worker_id: "worker-cartae".into(),
                provisioning_revision: 1,
            },
            command,
            request: WorkerRequestOperation::ReserveResultSlot { slot: slot.clone() },
        };
        legacy.validate().unwrap();
        let old_wire = serde_json::to_value(&legacy).unwrap();
        assert_eq!(old_wire["request"]["operation"], "reserve_result_slot");
        assert!(old_wire["request"].get("expires_at_ms").is_none());
        let mut bounded = legacy.clone();
        bounded.request = WorkerRequestOperation::ReserveResultSlotUntil {
            slot: slot.clone(),
            expires_at_ms: 1234,
        };
        bounded.validate().unwrap();
        let wire = serde_json::to_value(&bounded).unwrap();
        assert_eq!(wire["request"]["operation"], "reserve_result_slot_until");
        assert_eq!(wire["request"]["expires_at_ms"], 1234);
        assert_eq!(
            serde_json::from_value::<WorkerRequest>(wire).unwrap(),
            bounded
        );
        bounded.request = WorkerRequestOperation::ReserveResultSlotUntil {
            slot,
            expires_at_ms: 0,
        };
        assert_eq!(bounded.validate(), Err(WorkerRefusal::InvalidEnvelope));
        assert_eq!(
            serde_json::to_value(WorkerCapability::ResultSlotDeadlineV1).unwrap(),
            "result_slot_deadline_v1"
        );
        assert_eq!(
            serde_json::to_value(WorkerRefusal::ResultSlotExpired).unwrap(),
            "result_slot_expired"
        );
        assert_eq!(serde_json::to_value(&legacy).unwrap(), old_wire);
    }

    #[test]
    fn routing168_ids_et_probe_v2_sont_fermes() {
        assert!(is_routing_candidate_id("c001"));
        assert!(is_routing_candidate_id("c128"));
        assert!(is_routing_candidate_id("c512"));
        assert!(!is_routing_candidate_id("c01"));
        assert!(!is_routing_candidate_id("c513"));
        let probe = CandidateProbeV2 {
            resume: false,
            requires_workspace_write: false,
            required_tools: Vec::new(),
            version: WORKER_CANDIDATE_PROBE_V2_VERSION,
            correlation_id: "r".into(),
            connection_epoch: "e".into(),
            worker: WorkerIdentity {
                machine_id: "m".into(),
                worker_id: "w".into(),
                provisioning_revision: 1,
            },
            admission_id: "a".into(),
            policy_revision: 1,
            parent: ProviderPermissions {
                version: 1,
                source: "test".into(),
                run_id: "run".into(),
                provider_session_id: "session".into(),
                provider_instance_id: "instance".into(),
                revision: 1,
                driver: "driver".into(),
                cwd: "/p".into(),
                runtime_mode: "test".into(),
                interaction_mode: "test".into(),
                provider_policy: serde_json::json!({}),
            },
            candidates: (1..=128)
                .map(|n| CandidateProbeV2Candidate {
                    service_tier: None,
                    candidate_id: format!("c{n:03}"),
                    project_id: "p".into(),
                    origin_host: "o".into(),
                    origin_cwd: "/o".into(),
                    source_root: "/o".into(),
                    remote_root: "/r".into(),
                    source_root_identity: "i".into(),
                    relative_cwd: ".".into(),
                    expected_base_commit: None,
                    engine: "codex".into(),
                    connection_id: "conn".into(),
                    agent_type: "codex".into(),
                    model: "gpt".into(),
                    effort: None,
                    workload: AutoDelegateWorkload::General,
                    posture: None,
                    workspace: None,
                })
                .collect(),
        };
        assert!(probe.validate_shape().is_ok());
        let old = serde_json::to_value(&probe).unwrap();
        assert!(old.get("required_tools").is_none());
        assert!(old.get("requires_workspace_write").is_none());
        assert_eq!(
            serde_json::from_value::<CandidateProbeV2>(old).unwrap(),
            probe
        );
        let mut tools = probe.clone();
        tools.required_tools = vec![WorkloadTool::Docker];
        assert!(tools.validate_shape().is_ok());
        assert_eq!(
            serde_json::from_value::<CandidateProbeV2>(serde_json::to_value(&tools).unwrap())
                .unwrap(),
            tools
        );
        tools.requires_workspace_write = true;
        assert_eq!(
            serde_json::from_value::<CandidateProbeV2>(serde_json::to_value(&tools).unwrap())
                .unwrap(),
            tools
        );
        let mut invalid_write = probe.clone();
        invalid_write.requires_workspace_write = true;
        assert!(invalid_write.validate_shape().is_err());
        tools.required_tools.push(WorkloadTool::Docker);
        assert!(tools.validate_shape().is_err());
        assert!(
            serde_json::from_value::<WorkloadTool>(serde_json::json!("arbitrary_command")).is_err()
        );
        let mut too_many = probe.clone();
        too_many.candidates.push(probe.candidates[0].clone());
        assert_eq!(
            too_many.validate_shape(),
            Err(WorkerRefusal::InvalidEnvelope)
        );
    }

    #[test]
    fn routing168_auto_v2_preserve_le_defaut_general() {
        let value = serde_json::json!({"request_id":"r","task":"t","cwd":"/p"});
        let parsed: AutoDelegateV2 = serde_json::from_value(value).unwrap();
        assert_eq!(parsed.workload, AutoDelegateWorkload::General);
        assert_eq!(parsed.expected_base_commit, None);
        let invalid =
            serde_json::json!({"request_id":"r","task":"t","cwd":"/p","workload":"unknown"});
        assert!(serde_json::from_value::<AutoDelegateV2>(invalid).is_err());
    }
}

#[cfg(test)]
mod workspace_repair185_tests {
    use super::*;
    #[test]
    fn spec185_workspace_repair_contract_is_closed_and_paths_bounded() {
        let valid = WorkspaceRepairRequestV1 {
            request_id: "repair185".into(),
            target_cwd: "/mnt/storage/project/worktrees/task185".into(),
            expected_head: "1".repeat(40),
        };
        valid.validate().unwrap();
        for path in ["relative", "/project/../other", "/project/\nfile", ""] {
            let mut request = valid.clone();
            request.target_cwd = path.into();
            assert!(request.validate().is_err());
        }
        let native = NativeDelegationRequest::RepairWorkspace {
            task_id: "task185".into(),
            repair: valid,
        };
        let mut value = serde_json::to_value(native).unwrap();
        value["force"] = serde_json::json!(true);
        assert!(serde_json::from_value::<NativeDelegationRequest>(value).is_err());
    }
    #[test]
    fn spec185_repair_wire_accepts_commit_and_rejects_unknown_phase() {
        let request = WorkspaceRepairRequestV1 {
            request_id: "repair185".into(),
            target_cwd: "/srv/project185/task".into(),
            expected_head: "1".repeat(40),
        };
        let mut response = WorkerResponse {
            version: REMOTE_WORKER_VERSION,
            correlation_id: "reply185".into(),
            connection_epoch: "epoch185".into(),
            worker: WorkerIdentity {
                machine_id: "machine185".into(),
                worker_id: "worker185".into(),
                provisioning_revision: 1,
            },
            command: WorkerCommandIdentity {
                command_id: "command185".into(),
                task_id: "task185".into(),
                instance_id: "instance185".into(),
                generation: 1,
            },
            response: WorkerResponseOperation::WorkspaceRepair {
                status: WorkspaceRepairStatusV1 {
                    request,
                    phase: "committed".into(),
                    prepared: None,
                    proof: None,
                    code: None,
                },
            },
        };
        response.validate().unwrap();
        if let WorkerResponseOperation::WorkspaceRepair { status } = &mut response.response {
            status.phase = "unverified185".into();
        }
        assert!(response.validate().is_err());
    }
}

#[cfg(test)]
mod commit_view_reader221_tests {
    use super::*;
    #[test]
    fn spec221_c19_origin_root_is_a_narrow_view_only_envelope_not_a_parent_permission() {
        let request = WorkerPrepare {
            resume: None,
            service_tier: None,
            machine_id: "cartae".into(),
            project_id: "project".into(),
            provisioning_revision: 1,
            mapping_revision: 1,
            origin_host: "origin".into(),
            origin_cwd: "/source".into(),
            source_root: "/source".into(),
            remote_root: "/mirror".into(),
            source_root_identity: "git:source".into(),
            relative_cwd: ".".into(),
            base_commit: Some("a".repeat(40)),
            agent_type: "codex".into(),
            model: "fixture".into(),
            effort: None,
            posture: Some(SpawnPosture::Discovery),
            workspace: Some(WorkspaceRequest::CommitView {}),
            parent: ProviderPermissions {
                version: 1,
                source: "provider_turn".into(),
                run_id: "run".into(),
                provider_session_id: "session".into(),
                provider_instance_id: "instance".into(),
                revision: 1,
                cwd: "/source/.worktrees/parent".into(),
                driver: "codex_app_server".into(),
                runtime_mode: "approval-required".into(),
                interaction_mode: "default".into(),
                // Depuis 6807571d, `dangerFullAccess` accorde une portée source sans restriction ;
                // pour prouver l'enveloppe étroite CommitView, le parent doit être restreint à son worktree.
                provider_policy: serde_json::json!({"kind":"codex","approval_policy":"never",
                    "approvals_reviewer":"user","sandbox_policy":{"type":"readOnly","networkAccess":false}}),
            },
        };
        request.validate().unwrap();
        let serialized = serde_json::to_vec(&request).unwrap();
        let decoded: WorkerPrepare = serde_json::from_slice(&serialized).unwrap();
        decoded.validate().unwrap();
        for workspace in [
            None,
            Some(WorkspaceRequest::Shared {}),
            Some(WorkspaceRequest::Worktree {
                base_ref: None,
                branch: None,
            }),
        ] {
            let mut wrong = request.clone();
            wrong.workspace = workspace;
            assert_eq!(wrong.validate(), Err(WorkerRefusal::InvalidEnvelope));
        }
        let mut wrong = request.clone();
        wrong.posture = Some(SpawnPosture::Development);
        assert_eq!(wrong.validate(), Err(WorkerRefusal::InvalidEnvelope));
        wrong = request.clone();
        wrong.relative_cwd = ".worktrees/other".into();
        assert_eq!(wrong.validate(), Err(WorkerRefusal::InvalidEnvelope));
        wrong = request.clone();
        wrong.base_commit = None;
        assert_eq!(wrong.validate(), Err(WorkerRefusal::InvalidEnvelope));
        wrong = request.clone();
        wrong.origin_cwd = "/source/other".into();
        assert_eq!(wrong.validate(), Err(WorkerRefusal::InvalidEnvelope));
        wrong = request.clone();
        wrong.parent.cwd = "/source-elsewhere/parent".into();
        assert_eq!(wrong.validate(), Err(WorkerRefusal::InvalidEnvelope));
        wrong = request.clone();
        wrong.parent.cwd = "/source/.worktrees/../parent".into();
        assert_eq!(wrong.validate(), Err(WorkerRefusal::InvalidEnvelope));
        assert_eq!(serde_json::to_vec(&request).unwrap(), serialized);
    }

    #[test]
    fn spec221_c19_conservation_wire_is_closed_and_bound_to_a_preparation_identity() {
        let request = WorkerRequest {
            version: REMOTE_WORKER_VERSION,
            correlation_id: "c19-close".into(),
            connection_epoch: "c19-epoch".into(),
            worker: WorkerIdentity {
                machine_id: "local".into(),
                worker_id: "worker221".into(),
                provisioning_revision: 1,
            },
            command: WorkerCommandIdentity {
                command_id: "command221".into(),
                task_id: "task221".into(),
                instance_id: String::new(),
                generation: 0,
            },
            request: WorkerRequestOperation::ConserveCommitView {
                prepare_digest: "a".repeat(64),
            },
        };
        request.validate().unwrap();
        let value = serde_json::to_value(&request).unwrap();
        assert_eq!(
            value["request"],
            serde_json::json!({"operation":"conserve_commit_view","prepare_digest":"a".repeat(64)})
        );
        let mut extra = value.clone();
        extra["request"]["path"] = serde_json::json!("/untrusted");
        assert!(serde_json::from_value::<WorkerRequest>(extra).is_err());
        let mut wrong = request.clone();
        wrong.command.instance_id = "active-instance".into();
        wrong.command.generation = 1;
        assert_eq!(wrong.validate(), Err(WorkerRefusal::InvalidEnvelope));
        wrong = request.clone();
        wrong.request = WorkerRequestOperation::ConserveCommitView {
            prepare_digest: "not-a-digest".into(),
        };
        assert_eq!(wrong.validate(), Err(WorkerRefusal::InvalidEnvelope));
        let mut response = WorkerResponse {
            version: request.version,
            correlation_id: request.correlation_id,
            connection_epoch: request.connection_epoch,
            worker: request.worker,
            command: request.command,
            response: WorkerResponseOperation::CommitViewConserved {
                prepare_digest: "a".repeat(64),
            },
        };
        response.validate().unwrap();
        response.response = WorkerResponseOperation::CommitViewConserved {
            prepare_digest: String::new(),
        };
        assert_eq!(response.validate(), Err(WorkerRefusal::InvalidEnvelope));
        assert_eq!(
            serde_json::to_value(WorkerCapability::WorkspaceViewV1).unwrap(),
            "workspace_view_v1"
        );
    }

    #[test]
    fn spec221_c19_file_wire_binds_execution_and_rejects_paths_and_extra_authority() {
        let value = serde_json::json!({"version":REMOTE_WORKER_VERSION,"correlation_id":"view-file-read","connection_epoch":"view-epoch",
            "worker":{"machine_id":"cartae","worker_id":"worker-view","provisioning_revision":1},
            "command":{"command_id":"view-command","task_id":"view-task","instance_id":"view-instance","generation":1},
            "request":{"operation":"read_commit_view_file","path":"sub/file.js","execution":{
                "command":{"command_id":"view-command","task_id":"view-task","instance_id":"view-instance","generation":1},
                "mission_id":"view-mission","round":1,"execution_id":"view-execution","execution_generation":1}}});
        let request: WorkerRequest = serde_json::from_value(value.clone()).unwrap();
        request.validate().unwrap();
        assert!(
            request.request.requires_commit_view_reader()
                && !request.request.requires_commit_view_creation()
        );
        for path in [
            "",
            "/etc/passwd",
            "../file",
            "sub/../file",
            "./file",
            "sub//file",
            "sub\\file",
            "sub/",
            "sub/\nfile",
        ] {
            let mut wrong = value.clone();
            wrong["request"]["path"] = serde_json::json!(path);
            assert!(
                serde_json::from_value::<WorkerRequest>(wrong)
                    .unwrap()
                    .validate()
                    .is_err(),
                "{path:?}"
            );
        }
        let mut wrong = value.clone();
        wrong["request"]["execution"]["command"]["generation"] = serde_json::json!(2);
        assert!(
            serde_json::from_value::<WorkerRequest>(wrong)
                .unwrap()
                .validate()
                .is_err()
        );
        wrong = value.clone();
        wrong["request"]["proof_root"] = serde_json::json!("/PRIVATE");
        assert!(serde_json::from_value::<WorkerRequest>(wrong).is_err());
        let WorkerRequestOperation::ReadCommitViewFile { execution, path } = request.request else {
            unreachable!()
        };
        let mut response = WorkerResponse {
            version: request.version,
            worker: request.worker,
            command: request.command,
            correlation_id: request.correlation_id,
            connection_epoch: request.connection_epoch,
            response: WorkerResponseOperation::CommitViewFile {
                execution,
                path,
                available: true,
                reason: None,
                failure: None,
            },
        };
        response.validate().unwrap();
        if let WorkerResponseOperation::CommitViewFile { available, .. } = &mut response.response {
            *available = false;
        }
        assert!(
            response.validate().is_err(),
            "un refus sans cause ni code n'est pas complet"
        );
        if let WorkerResponseOperation::CommitViewFile {
            reason, failure, ..
        } = &mut response.response
        {
            *reason = Some(WorkerRefusal::ResourceLimit);
            *failure = Some(CommitViewFailure::OperationCapacity);
        }
        response.validate().unwrap();
    }

    #[test]
    fn spec221_c19_creation_refusal_is_closed_and_requires_preparation_identity() {
        let value = serde_json::json!({"version":REMOTE_WORKER_VERSION,"correlation_id":"reply221",
            "connection_epoch":"epoch221","worker":{"machine_id":"cartae","worker_id":"worker221","provisioning_revision":1},
            "command":{"command_id":"task221","task_id":"task221","instance_id":"","generation":0},
            "response":{"operation":"commit_view_rejected","reason":"workspace_prepare_failed","failure":"destination_volume_mismatch"}});
        let response: WorkerResponse = serde_json::from_value(value.clone()).unwrap();
        response.validate().unwrap();
        assert_eq!(serde_json::to_value(&response).unwrap(), value);
        for field in ["message", "stderr", "path"] {
            let mut extra = value.clone();
            extra["response"][field] = serde_json::json!("PRIVATE");
            assert!(serde_json::from_value::<WorkerResponse>(extra).is_err());
        }
        let mut wrong = response.clone();
        wrong.command.instance_id = "active".into();
        wrong.command.generation = 1;
        assert_eq!(wrong.validate(), Err(WorkerRefusal::InvalidEnvelope));
        wrong = response.clone();
        wrong.response = WorkerResponseOperation::CommitViewRejected {
            reason: WorkerRefusal::PermissionsChanged,
            failure: CommitViewFailure::DiskFull,
        };
        assert_eq!(wrong.validate(), Err(WorkerRefusal::InvalidEnvelope));
        wrong.response = WorkerResponseOperation::CommitViewRejected {
            reason: WorkerRefusal::PermissionsChanged,
            failure: CommitViewFailure::Unknown,
        };
        wrong.validate().unwrap();
        assert_eq!(
            serde_json::to_value(WorkerCapability::WorkspaceViewCreateV1).unwrap(),
            "workspace_view_create_v1"
        );
    }

    #[test]
    fn spec221_c19_reader_preserves_closed_workspace_shape_without_advertising_a_launch() {
        let value = serde_json::json!({"strategy":"commit_view"});
        let workspace = serde_json::from_value::<WorkspaceRequest>(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(&workspace).unwrap(), value);
        for extra in ["branch", "base_ref", "private"] {
            let mut invalid = value.clone();
            invalid[extra] = serde_json::json!("untrusted");
            assert!(serde_json::from_value::<WorkspaceRequest>(invalid).is_err());
        }
        // Aucun champ optionnel n'a été ajouté aux formes historiques.
        for value in [
            serde_json::json!({"strategy":"shared"}),
            serde_json::json!({"strategy":"worktree","base_ref":"a".repeat(40)}),
        ] {
            let decoded = serde_json::from_value::<WorkspaceRequest>(value.clone()).unwrap();
            assert_eq!(serde_json::to_value(decoded).unwrap(), value);
        }
    }
}

#[cfg(test)]
mod quota_authorization246_tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn spec246_accord_quota_canonique_rejouable_et_absence_compatible() {
        for operation in ["delegate", "auto_delegate_v2"] {
            let mut value = json!({"operation":operation,"request_id":"quota246","agent_type":"a","model":"m","task":"lecture","cwd":"/source"});
            if operation == "auto_delegate_v2" {
                value.as_object_mut().unwrap().remove("agent_type");
            }
            let baseline: NativeDelegationRequest = serde_json::from_value(value.clone()).unwrap();
            assert!(
                serde_json::to_value(&baseline)
                    .unwrap()
                    .get("quota_fallback_authorized")
                    .is_none()
            );
            value["quota_fallback_authorized"] = json!(true);
            let explicit: NativeDelegationRequest = serde_json::from_value(value.clone()).unwrap();
            assert_eq!(
                serde_json::to_value(explicit).unwrap()["quota_fallback_authorized"],
                true
            );
            value["quota_fallback_authorized"] = serde_json::Value::Null;
            assert!(serde_json::from_value::<NativeDelegationRequest>(value).is_err());
        }
    }

    #[test]
    fn spec323_roadmap_ref_validation_and_canonical_invariance() {
        let valid = RoadmapRef {
            project_id: "bridget".into(),
            item_id: "spec323-lot1a-roadmap-ref-liens".into(),
            url: Some(
                "https://roadmap.cartae.app/?project=bridget&item=spec323-lot1a-roadmap-ref-liens"
                    .into(),
            ),
        };
        assert!(valid.validate().is_ok());

        for bad in [
            RoadmapRef {
                project_id: "".into(),
                item_id: "ok".into(),
                url: None,
            },
            RoadmapRef {
                project_id: "bad/slash".into(),
                item_id: "ok".into(),
                url: None,
            },
            RoadmapRef {
                project_id: "bridget".into(),
                item_id: "bad space".into(),
                url: None,
            },
            RoadmapRef {
                project_id: "bridget".into(),
                item_id: "ok".into(),
                url: Some("javascript:alert(1)".into()),
            },
            RoadmapRef {
                project_id: "bridget".into(),
                item_id: "ok".into(),
                url: Some("https://roadmap.cartae.app/with space".into()),
            },
            RoadmapRef {
                project_id: "bridget".into(),
                item_id: "ok".into(),
                url: Some("file:///etc/passwd".into()),
            },
        ] {
            assert!(bad.validate().is_err(), "devait refuser {bad:?}");
        }

        // Invariance canonique lorsque roadmap_ref est absent.
        let raw = json!({
            "operation": "auto_delegate_v2",
            "request_id": "req-323-inv",
            "task": "test",
            "cwd": "/tmp"
        });
        let decoded: NativeDelegationRequest = serde_json::from_value(raw.clone()).unwrap();
        let reencoded = serde_json::to_value(&decoded).unwrap();
        assert!(reencoded.get("roadmap_ref").is_none());
        assert!(reencoded.get("tier").is_none());
        assert!(reencoded.get("pin").is_none());
    }

    #[test]
    fn spec326_capability_class_aliases_ordering_and_pin_validation() {
        use std::collections::BTreeMap;

        for (raw, expected) in [
            ("\"S\"", CapabilityClass::S),
            ("\"s\"", CapabilityClass::S),
            ("\"frontier\"", CapabilityClass::S),
            ("\"tier1\"", CapabilityClass::S),
            ("\"A\"", CapabilityClass::A),
            ("\"standard\"", CapabilityClass::A),
            ("\"tier2\"", CapabilityClass::A),
            ("\"B\"", CapabilityClass::B),
            ("\"light\"", CapabilityClass::B),
            ("\"tier3\"", CapabilityClass::B),
            ("\"C\"", CapabilityClass::C),
            ("\"micro\"", CapabilityClass::C),
        ] {
            let parsed: CapabilityClass = serde_json::from_str(raw).unwrap();
            assert_eq!(parsed, expected, "alias {raw}");
        }
        assert!(serde_json::from_str::<CapabilityClass>("\"Z\"").is_err());

        let mut map = BTreeMap::new();
        map.insert(CapabilityClass::C, vec!["m-c"]);
        map.insert(CapabilityClass::S, vec!["m-s"]);
        map.insert(CapabilityClass::B, vec!["m-b"]);
        map.insert(CapabilityClass::A, vec!["m-a"]);
        let keys: Vec<&str> = map.keys().map(|k| k.as_str()).collect();
        assert_eq!(keys, vec!["S", "A", "B", "C"]);

        // GraphModelTier conserve sa serialisation historique exacte pour le rollback.
        assert_eq!(
            serde_json::to_string(&GraphModelTier::Frontier).unwrap(),
            "\"frontier\""
        );
        assert_eq!(
            GraphModelTier::Frontier.to_capability_class(),
            CapabilityClass::S
        );
        assert_eq!(
            CapabilityClass::C.to_legacy_graph_tier(),
            GraphModelTier::Light
        );

        let ok_pin = DelegationPin {
            model: Some("gpt-6.2-astra".into()),
            engine: None,
            machine_id: Some("cartae".into()),
            reason: "Geometrie 3D monument Parix".into(),
            strict: true,
        };
        assert!(ok_pin.validate().is_ok());

        for bad_pin in [
            DelegationPin {
                model: Some("gpt-6.2-astra".into()),
                engine: None,
                machine_id: None,
                reason: "   ".into(),
                strict: true,
            },
            DelegationPin {
                model: None,
                engine: None,
                machine_id: None,
                reason: "Sans cible".into(),
                strict: true,
            },
            DelegationPin {
                model: Some("gpt-6.2-astra".into()),
                engine: None,
                machine_id: None,
                reason: "x".repeat(241),
                strict: true,
            },
        ] {
            assert!(bad_pin.validate().is_err());
        }
    }

    #[test]
    fn spec326_graph_skip_serializing_preserves_legacy_wire_format() {
        let legacy_graph = json!({
            "request_id": "g-326-compat",
            "steps": [{
                "step_id": "s1",
                "model_tier": "standard",
                "delegation": {
                    "request_id": "g-326-s1",
                    "cwd": "/tmp",
                    "task": "build"
                }
            }]
        });
        let decoded: DelegateGraphRequest = serde_json::from_value(legacy_graph).unwrap();
        let out = serde_json::to_value(&decoded).unwrap();
        assert!(out.get("on_approve_land").is_none());
        let s1 = &out["steps"][0];
        assert_eq!(s1["model_tier"], "standard");
        assert!(s1.get("tier").is_none());
        assert!(s1.get("pin").is_none());
        assert!(s1.get("owned_paths").is_none());
        assert!(s1.get("merge_from_steps").is_none());
        assert!(s1.get("git_join_only").is_none());
    }
}
