//! Résolution locale de l'identité appelante MCP.

use bridget_core::router::validate_agent_id;
use bridget_transport::greffe_authorization::is_valid_greffe_identity_component;
use bridget_transport::greffe_policy_refresh::{
    LiveMarker, MARKER_INVENTORY_VERSION, MarkerInventory, MarkerSource, StaleMarker,
    StaleMarkerReason,
};
use bridget_transport::protocol::IdentityCredential;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

const MAX_ANCESTORS: usize = 16;
const MAX_MARKER_BYTES: u64 = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IdentityError {
    LegacyMarker,
    IdentityNotFound,
    NamespaceConfiguration,
    DelegatedMcpOnly,
    T3SessionUnavailable,
    T3SessionUnavailableAt(&'static str),
}

impl IdentityError {
    /// Code stable présenté par la projection MCP.
    pub fn code(&self) -> &'static str {
        match self {
            Self::LegacyMarker => "legacy_marker",
            Self::IdentityNotFound => "identity_not_found",
            Self::NamespaceConfiguration => "namespace_configuration_invalid",
            Self::DelegatedMcpOnly => "delegated_mcp_only",
            Self::T3SessionUnavailable | Self::T3SessionUnavailableAt(_) => {
                "t3_session_unavailable"
            }
        }
    }

    /// Action proposée à l'appelant lorsque sa filiation ne peut pas être
    /// établie de manière sûre.
    pub fn remediation(&self) -> &'static str {
        match self {
            Self::LegacyMarker => {
                "relancez l'agent avec une version Bridget qui réécrit le marqueur agent-pids typé"
            }
            Self::IdentityNotFound => {
                "aucune identité utilisable dans ce processus MCP. Dans T3, vérifiez t3_code.bridget_session ; si l'attestation réussit, contrôlez mcp_servers.bridget.command : son chemin réel doit correspondre à l'exécutable choisi par T3 (T3CODE_BRIDGET_EXECUTABLE, sinon le lien installé $HOME/.local/bin/bridget), pas à une ancienne copie target/release. Corrigez uniquement l'entrée officielle, puis faites remonter sa configuration par la reprise native du fil ; un MCP déjà ouvert garde son ancien montage. Ne copiez aucune preuve ni identité d'un autre fil. Hors T3, lancez l'agent avec bridget codex ou bridget claude ; un sous-agent interne rend son résultat à son parent Bridget"
            }
            Self::NamespaceConfiguration => {
                "la configuration locale de Bridget est invalide ; vérifiez le dossier d’état (0700), les fichiers privés (0600, notamment agents.json), HOME, BRIDGET_HOME et BRIDGET_SOCKET, et retirez les anciennes variables BRIDGET_RUNTIME_*"
            }
            Self::DelegatedMcpOnly => {
                "un sous-agent interne utilise uniquement les outils MCP Bridget bridget_who et bridget_send"
            }
            Self::T3SessionUnavailableAt(detail) => detail,
            Self::T3SessionUnavailable => {
                "la session T3 ou son rattachement Bridget n'est plus vérifiable ; vérifiez le connecteur puis réessayez depuis la session active"
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentPidMarker {
    pub pid: u32,
    pub birth: u64,
    pub instance_id: String,
    pub name_file: PathBuf,
}

/// Preuve locale et éphémère d'un fournisseur interne rattaché à son parent.
/// Elle ne contient ni credential, ni identifiant de session fournisseur brut.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DelegatedPidMarker {
    pub pid: u32,
    pub birth: u64,
    pub parent_instance_id: String,
    pub parent_name_file: PathBuf,
    pub provider: String,
    pub child_ref: String,
    pub owner: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedIdentity {
    pub name: String,
    pub instance_id: String,
    pub delegated_origin: Option<bridget_core::DelegatedOrigin>,
}

impl ResolvedIdentity {
    /// Seul le rattachement du processus désigne la session. Son nom peut
    /// changer depuis le lancement. Ne publier ni instance ni preuve privée.
    pub(crate) fn public_card<'a>(
        &self,
        mut agents: impl Iterator<Item = &'a bridget_transport::protocol::AgentInfo>,
    ) -> serde_json::Value {
        let display_name = agents
            .find(|agent| agent.agent_id == self.name)
            .map(|agent| agent.display_name.as_str())
            .filter(|name| !name.trim().is_empty() && *name != "Agent non identifié");
        serde_json::json!({"agent_id":self.name,"display_name":display_name})
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct PrivateIdentity {
    agent_id: String,
    instance_id: String,
    credential: IdentityCredential,
}

pub(crate) fn credential_path(root: &Path, instance_id: &str) -> PathBuf {
    root.join("agent-names").join(format!(
        "proof-{:x}.json",
        Sha256::digest(instance_id.as_bytes())
    ))
}

/// Écriture côté wrapper, donc également sur l'hôte distant d'un tunnel SSH.
pub(crate) fn save_credential(
    root: &Path,
    agent_id: &str,
    instance_id: &str,
    credential: IdentityCredential,
) -> Result<(), String> {
    let path = credential_path(root, instance_id);
    crate::environment::ensure_private_directory(root)?;
    crate::environment::validate_private_directory_if_present(&root.join("agent-names"))?;
    crate::environment::validate_state_file(&path, false)?;
    let identity = PrivateIdentity {
        agent_id: agent_id.into(),
        instance_id: instance_id.into(),
        credential,
    };
    let bytes = serde_json::to_vec(&identity).map_err(|_| "identité privée non sérialisable")?;
    bridget_transport::fsutil::write_private_file_atomic(&path, &bytes)
        .map_err(|_| "impossible de conserver la preuve privée de rattachement".into())
}

pub(crate) fn auxiliary_registration(
    agent_id: &str,
    instance_id: &str,
    socket: &Path,
) -> Result<bridget_transport::WrapperToDaemon, String> {
    let root = socket.parent().ok_or("socket sans répertoire privé")?;
    let credential = load_credential(root, agent_id, instance_id)?;
    Ok(bridget_transport::WrapperToDaemon::RegisterAuxiliary {
        agent_id: agent_id.into(),
        instance_id: instance_id.into(),
        credential,
    })
}

fn load_credential(
    root: &Path,
    agent_id: &str,
    instance_id: &str,
) -> Result<IdentityCredential, String> {
    let invalid = || {
        "auxiliary_credential_required : relancez le wrapper et son client auxiliaire".to_string()
    };
    let path = credential_path(root, instance_id);
    crate::environment::validate_private_directory_if_present(root).map_err(|_| invalid())?;
    crate::environment::validate_private_directory_if_present(&root.join("agent-names"))
        .map_err(|_| invalid())?;
    crate::environment::validate_state_file(&path, false).map_err(|_| invalid())?;
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| invalid())?;
    let metadata = file.metadata().map_err(|_| invalid())?;
    if !metadata.is_file() || metadata.len() > MAX_MARKER_BYTES {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    file.take(MAX_MARKER_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| invalid())?;
    if bytes.len() as u64 > MAX_MARKER_BYTES {
        return Err(invalid());
    }
    let identity: PrivateIdentity = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    if identity.agent_id != agent_id || identity.instance_id != instance_id {
        return Err(invalid());
    }
    Ok(identity.credential)
}

/// Empreinte d'une clé, seule forme transmise d'un poste à l'autre.
pub(crate) fn credential_digest(credential: &IdentityCredential) -> String {
    format!(
        "{:x}",
        Sha256::digest(credential.expose_for_attestation().as_bytes())
    )
}

/// Vrai si cette clé est conservée dans l'espace privé de ce poste. Un autre
/// poste peut annoncer le même nom, pas y écrire.
pub(crate) fn holds_credential(
    root: &Path,
    agent_id: &str,
    instance_id: &str,
    digest: &str,
) -> bool {
    load_credential(root, agent_id, instance_id)
        .is_ok_and(|credential| credential_digest(&credential) == digest)
}

pub(crate) fn forget_credential(root: &Path, instance_id: &str) {
    let _ = std::fs::remove_file(credential_path(root, instance_id));
}

/// Fixture de protocole uniquement : aucun vrai daemon n'est simulé ici.
/// Les tests d'autorisation obtiennent leur preuve par Registered.
#[cfg(test)]
pub(crate) fn mock_private_identity(socket: &Path, agent_id: &str, instance_id: &str) {
    if !socket.exists() {
        return;
    }
    let root = socket.parent().unwrap();
    assert_ne!(root, std::env::temp_dir());
    save_credential(
        root,
        agent_id,
        instance_id,
        IdentityCredential::new(format!("mock-{}", uuid::Uuid::new_v4())),
    )
    .unwrap();
}

#[cfg(test)]
pub(crate) fn mock_socket(label: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!(
        "bm-{label}-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..10]
    ));
    crate::environment::ensure_private_directory(&root).unwrap();
    root.join("b.sock")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MarkerScanError {
    InvalidObservationTime,
    HostUnavailable,
    DirectoryNotCanonical,
    DirectoryUnreadable,
    InvalidMarker { marker: String },
    UnsupportedMarkerType { marker: String },
    UnsupportedNameFileType { marker: String },
    NoLiveMarker,
}

impl fmt::Display for MarkerScanError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidObservationTime => write!(formatter, "instant d'observation invalide"),
            Self::HostUnavailable => write!(formatter, "nom d'hôte local indisponible"),
            Self::DirectoryNotCanonical => write!(
                formatter,
                "le répertoire de marqueurs doit être absolu et canonique"
            ),
            Self::DirectoryUnreadable => {
                write!(formatter, "répertoire de marqueurs illisible")
            }
            Self::InvalidMarker { marker } => {
                write!(formatter, "marqueur invalide ou illisible : {marker}")
            }
            Self::UnsupportedMarkerType { marker } => {
                write!(
                    formatter,
                    "type de fichier de marqueur non pris en charge : {marker}"
                )
            }
            Self::UnsupportedNameFileType { marker } => write!(
                formatter,
                "type de fichier de nom non pris en charge pour le marqueur : {marker}"
            ),
            Self::NoLiveMarker => write!(formatter, "aucun marqueur vivant observé"),
        }
    }
}

impl std::error::Error for MarkerScanError {}

pub trait ProcessTree {
    fn birth(&self, pid: u32) -> Option<u64>;
    fn parent(&self, pid: u32) -> Option<u32>;
}

pub fn resolve_current() -> Result<String, IdentityError> {
    resolve_current_identity().map(|identity| identity.name)
}

/// Résout atomiquement le nom affiché et la portée stable d'instance.
pub fn resolve_current_identity() -> Result<ResolvedIdentity, IdentityError> {
    let name_file = std::env::var_os("BRIDGET_AGENT_ID_FILE").map(PathBuf::from);
    let expected_instance_id = std::env::var("BRIDGET_AGENT_INSTANCE_ID")
        .ok()
        .filter(|value| !value.is_empty());
    let namespace = crate::environment::Namespace::from_environment()
        .map_err(|_| IdentityError::NamespaceConfiguration)?;
    resolve_identity_with_delegation_scoped(
        name_file.as_deref(),
        &namespace.root.join("agent-pids"),
        &namespace.root.join("delegated-pids"),
        expected_instance_id.as_deref(),
        std::process::id(),
        &SystemProcessTree,
        Some(&namespace.root),
        false,
    )
}

/// Résolution réservée à la façade MCP. Elle accepte la preuve enfant, sans la
/// transformer en identité principale utilisable par la CLI.
pub(crate) fn resolve_current_mcp_identity() -> Result<ResolvedIdentity, IdentityError> {
    // Une preuve explicite refusée ferme l'appel avant toute lecture PID.
    let session_identity = crate::t3code_mcp::resolve_current().transpose()?;
    let name_file = std::env::var_os("BRIDGET_AGENT_ID_FILE").map(PathBuf::from);
    let expected_instance_id = std::env::var("BRIDGET_AGENT_INSTANCE_ID")
        .ok()
        .filter(|value| !value.is_empty());
    let namespace = crate::environment::Namespace::from_environment()
        .map_err(|_| IdentityError::NamespaceConfiguration)?;
    let native_identity = resolve_identity_with_delegation_scoped(
        name_file.as_deref(),
        &namespace.root.join("agent-pids"),
        &namespace.root.join("delegated-pids"),
        expected_instance_id.as_deref(),
        std::process::id(),
        &SystemProcessTree,
        Some(&namespace.root),
        true,
    );
    let delegated_marker_present = session_identity.is_some()
        && native_identity.is_err()
        && has_delegated_marker(
            &namespace.root.join("delegated-pids"),
            std::process::id(),
            &SystemProcessTree,
        );
    combine_session_identity(session_identity, native_identity, delegated_marker_present)
}

/// Même catalogue statique que tools/list. Aucune attestation HTTP ni
/// inscription du lecteur. Un marqueur enfant interdit cette commande.
pub(crate) fn local_catalogue_reader() -> Result<ResolvedIdentity, IdentityError> {
    let namespace = crate::environment::Namespace::from_environment()
        .map_err(|_| IdentityError::NamespaceConfiguration)?;
    if has_delegated_marker(
        &namespace.root.join("delegated-pids"),
        std::process::id(),
        &SystemProcessTree,
    ) {
        return Err(IdentityError::DelegatedMcpOnly);
    }
    Ok(ResolvedIdentity {
        name: "local-catalogue-reader".into(),
        instance_id: "local-catalogue-reader".into(),
        delegated_origin: None,
    })
}

pub(crate) fn has_delegated_marker(
    directory: &Path,
    pid: u32,
    processes: &impl ProcessTree,
) -> bool {
    let mut current = Some(pid);
    for _ in 0..MAX_ANCESTORS {
        let Some(candidate) = current else { break };
        match fs::symlink_metadata(directory.join(candidate.to_string())) {
            Ok(_) => return true,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return true,
        }
        current = processes
            .parent(candidate)
            .filter(|parent| *parent > 1 && *parent != candidate);
    }
    false
}

fn combine_session_identity(
    session: Option<ResolvedIdentity>,
    native: Result<ResolvedIdentity, IdentityError>,
    delegated_marker_present: bool,
) -> Result<ResolvedIdentity, IdentityError> {
    match (session, native) {
        (None, native) => native,
        (Some(session), Ok(native)) => {
            if session.name != native.name || session.instance_id != native.instance_id {
                return Err(IdentityError::T3SessionUnavailable);
            }
            // Une preuve de session ne transforme pas un enfant interne connu
            // en principal. La liste blanche MCP de sa filiation reste active.
            Ok(ResolvedIdentity {
                delegated_origin: native.delegated_origin,
                ..session
            })
        }
        (Some(_), Err(error)) if delegated_marker_present => Err(error),
        (Some(session), Err(_)) => Ok(session),
    }
}

/// Identifiant d'instance stable du wrapper qui héberge la façade MCP.
///
/// Il ne dépend jamais du nom dynamique de l'agent : ce dernier peut changer
/// entre deux appels, alors que l'instance reste la portée du contrat
/// d'idempotence 012 pendant toute la vie du wrapper.
pub fn resolve_current_instance_id() -> Result<String, IdentityError> {
    resolve_current_identity().map(|identity| identity.instance_id)
}

pub(crate) struct SystemProcessTree;
impl ProcessTree for SystemProcessTree {
    fn birth(&self, pid: u32) -> Option<u64> {
        crate::managed_process::process_birth(pid).ok()
    }
    fn parent(&self, pid: u32) -> Option<u32> {
        process_parent(pid).ok()
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn process_parent(pid: u32) -> std::io::Result<u32> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let expected = std::mem::size_of::<libc::proc_bsdinfo>();
    // SAFETY: le tampon de sortie est valide en mémoire pour toute la taille en octets passée à l'appel noyau, et la longueur écrite est contrôlée au retour.
    let written = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            expected as libc::c_int,
        )
    };
    if written != expected as libc::c_int {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: l'appel système précédent a retourné un succès garantissant l'initialisation complète de la structure par le noyau.
    Ok(unsafe { info.assume_init() }.pbi_ppid)
}

#[cfg(target_os = "linux")]
pub(crate) fn process_parent(pid: u32) -> std::io::Result<u32> {
    let status = fs::read_to_string(format!("/proc/{pid}/status"))?;
    status
        .lines()
        .find_map(|line| line.strip_prefix("PPid:"))
        .and_then(|value| value.trim().parse().ok())
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidData, "PPid absent"))
}

/// Résout le fichier dynamique d'abord ; sinon, le premier ancêtre dont le
/// marqueur typé correspond encore au processus vivant.
pub fn resolve_with(
    name_file: Option<&Path>,
    marker_directory: &Path,
    expected_instance_id: Option<&str>,
    pid: u32,
    processes: &impl ProcessTree,
) -> Result<String, IdentityError> {
    resolve_identity_with(
        name_file,
        marker_directory,
        expected_instance_id,
        pid,
        processes,
    )
    .map(|identity| identity.name)
}

/// Résout l'identité complète. Si le processus MCP ne reçoit pas les
/// variables applicatives du wrapper, le marqueur typé valide devient la
/// source de vérité du nom et de l'instance.
pub fn resolve_identity_with(
    name_file: Option<&Path>,
    marker_directory: &Path,
    expected_instance_id: Option<&str>,
    pid: u32,
    processes: &impl ProcessTree,
) -> Result<ResolvedIdentity, IdentityError> {
    resolve_identity_scoped(
        name_file,
        marker_directory,
        expected_instance_id,
        pid,
        processes,
        None,
    )
}

fn resolve_identity_scoped(
    name_file: Option<&Path>,
    marker_directory: &Path,
    expected_instance_id: Option<&str>,
    pid: u32,
    processes: &impl ProcessTree,
    namespace: Option<&Path>,
) -> Result<ResolvedIdentity, IdentityError> {
    let permitted = |path: &Path| {
        namespace.is_none_or(|root| {
            path.starts_with(root) && crate::environment::validate_state_file(path, false).is_ok()
        })
    };
    if let (Some(instance_id), Some(path)) = (expected_instance_id, name_file)
        && permitted(path)
        && let Some(name) = read_name(path)
    {
        return Ok(ResolvedIdentity {
            name,
            instance_id: instance_id.to_string(),
            delegated_origin: None,
        });
    }
    let mut current = Some(pid);
    for _ in 0..MAX_ANCESTORS {
        let Some(candidate) = current else { break };
        let marker_path = marker_directory.join(candidate.to_string());
        if marker_path.exists() {
            if !permitted(&marker_path) {
                return Err(IdentityError::IdentityNotFound);
            }
            let raw =
                fs::read_to_string(&marker_path).map_err(|_| IdentityError::IdentityNotFound)?;
            let marker: AgentPidMarker =
                serde_json::from_str(&raw).map_err(|_| IdentityError::LegacyMarker)?;
            if marker.pid == candidate
                && !marker.instance_id.is_empty()
                && expected_instance_id.is_none_or(|expected| expected == marker.instance_id)
                && processes.birth(candidate) == Some(marker.birth)
                && permitted(&marker.name_file)
                && let Some(name) = read_name(&marker.name_file)
            {
                return Ok(ResolvedIdentity {
                    name,
                    instance_id: marker.instance_id,
                    delegated_origin: None,
                });
            }
        }
        current = processes
            .parent(candidate)
            .filter(|parent| *parent > 1 && *parent != candidate);
    }
    Err(IdentityError::IdentityNotFound)
}

#[allow(clippy::too_many_arguments)]
#[cfg(test)]
fn resolve_identity_with_delegation(
    name_file: Option<&Path>,
    marker_directory: &Path,
    delegated_marker_directory: &Path,
    expected_instance_id: Option<&str>,
    pid: u32,
    processes: &impl ProcessTree,
    allow_delegated: bool,
) -> Result<ResolvedIdentity, IdentityError> {
    resolve_identity_with_delegation_scoped(
        name_file,
        marker_directory,
        delegated_marker_directory,
        expected_instance_id,
        pid,
        processes,
        None,
        allow_delegated,
    )
}

#[allow(clippy::too_many_arguments)]
fn resolve_identity_with_delegation_scoped(
    name_file: Option<&Path>,
    marker_directory: &Path,
    delegated_marker_directory: &Path,
    expected_instance_id: Option<&str>,
    pid: u32,
    processes: &impl ProcessTree,
    namespace: Option<&Path>,
    allow_delegated: bool,
) -> Result<ResolvedIdentity, IdentityError> {
    let permitted = |path: &Path| {
        namespace.is_none_or(|root| {
            path.starts_with(root) && crate::environment::validate_state_file(path, false).is_ok()
        })
    };
    let mut current = Some(pid);
    for _ in 0..MAX_ANCESTORS {
        let Some(candidate) = current else { break };
        let path = delegated_marker_directory.join(candidate.to_string());
        // `exists()` suit les liens et ignore un lien cassé. La présence de
        // toute entrée enfant, même cassée, doit fermer le repli principal.
        if fs::symlink_metadata(&path).is_ok() {
            if !permitted(&path) {
                return Err(IdentityError::IdentityNotFound);
            }
            let marker =
                read_delegated_marker_file(&path).map_err(|_| IdentityError::IdentityNotFound)?;
            let valid = marker.pid == candidate
                && marker.birth > 0
                && marker.parent_instance_id.len() <= 256
                && !marker.parent_instance_id.is_empty()
                && expected_instance_id
                    .is_none_or(|expected| expected == marker.parent_instance_id)
                && processes.birth(candidate) == Some(marker.birth)
                && matches!(marker.provider.as_str(), "codex" | "claude" | "cursor")
                && marker.child_ref.len() == 16
                && marker
                    .child_ref
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit())
                && !marker.owner.is_empty()
                && marker.owner.len() <= 128
                && permitted(&marker.parent_name_file);
            if !valid {
                return Err(IdentityError::IdentityNotFound);
            }
            let name =
                read_name(&marker.parent_name_file).ok_or(IdentityError::IdentityNotFound)?;
            if !allow_delegated {
                return Err(IdentityError::DelegatedMcpOnly);
            }
            return Ok(ResolvedIdentity {
                name,
                instance_id: marker.parent_instance_id,
                delegated_origin: Some(bridget_core::DelegatedOrigin {
                    provider: marker.provider,
                    child_ref: marker.child_ref,
                }),
            });
        }
        current = processes
            .parent(candidate)
            .filter(|parent| *parent > 1 && *parent != candidate);
    }
    resolve_identity_scoped(
        name_file,
        marker_directory,
        expected_instance_id,
        pid,
        processes,
        namespace,
    )
}

fn read_delegated_marker_file(path: &Path) -> Result<DelegatedPidMarker, ()> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| ())?;
    let metadata = file.metadata().map_err(|_| ())?;
    if !metadata.is_file() || metadata.len() > MAX_MARKER_BYTES {
        return Err(());
    }
    let mut bytes = Vec::new();
    file.take(MAX_MARKER_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ())?;
    if bytes.len() as u64 > MAX_MARKER_BYTES {
        return Err(());
    }
    serde_json::from_slice(&bytes).map_err(|_| ())
}

pub fn write_marker(
    marker_directory: &Path,
    pid: u32,
    birth: u64,
    instance_id: &str,
    name_file: &Path,
) -> std::io::Result<()> {
    crate::environment::ensure_private_directory(marker_directory)
        .map_err(std::io::Error::other)?;
    let marker = AgentPidMarker {
        pid,
        birth,
        instance_id: instance_id.to_string(),
        name_file: name_file.to_path_buf(),
    };
    let path = marker_directory.join(pid.to_string());
    crate::environment::validate_state_file(&path, false).map_err(std::io::Error::other)?;
    bridget_transport::fsutil::write_private_file_atomic(&path, &serde_json::to_vec(&marker)?)
}

/// Publication atomique sans remplacement, pour un adaptateur qui ne possède
/// pas encore le PID. Le lien dur évite la course « exists puis rename » entre
/// deux ponts ; un marqueur concurrent, même périmé, reste intact.
pub(crate) fn write_marker_if_absent(
    marker_directory: &Path,
    marker: &AgentPidMarker,
) -> std::io::Result<()> {
    crate::environment::ensure_private_directory(marker_directory)
        .map_err(std::io::Error::other)?;
    let temporary = marker_directory.join(format!(".t3-{}.tmp", uuid::Uuid::new_v4()));
    let path = marker_directory.join(marker.pid.to_string());
    bridget_transport::fsutil::write_private_file_atomic(&temporary, &serde_json::to_vec(marker)?)?;
    let result = fs::hard_link(&temporary, &path);
    let _ = fs::remove_file(temporary);
    result
}

pub(crate) fn write_delegated_marker_if_absent(
    marker_directory: &Path,
    marker: &DelegatedPidMarker,
) -> std::io::Result<()> {
    crate::environment::ensure_private_directory(marker_directory)
        .map_err(std::io::Error::other)?;
    let temporary = marker_directory.join(format!(".t3-child-{}.tmp", uuid::Uuid::new_v4()));
    let path = marker_directory.join(marker.pid.to_string());
    bridget_transport::fsutil::write_private_file_atomic(&temporary, &serde_json::to_vec(marker)?)?;
    let result = fs::hard_link(&temporary, &path);
    let _ = fs::remove_file(temporary);
    result
}

/// Produit un inventaire complet sur l'hôte qui possède réellement les PID.
pub fn scan_marker_directory(
    marker_directory: &Path,
    observed_at: i64,
) -> Result<MarkerInventory, MarkerScanError> {
    let host = local_hostname()?;
    scan_marker_directory_with(marker_directory, host, observed_at, &SystemProcessTree)
}

fn scan_marker_directory_with(
    marker_directory: &Path,
    host: String,
    observed_at: i64,
    processes: &impl ProcessTree,
) -> Result<MarkerInventory, MarkerScanError> {
    if observed_at <= 0 {
        return Err(MarkerScanError::InvalidObservationTime);
    }
    if host.is_empty() || host != host.trim() || host.chars().any(char::is_control) {
        return Err(MarkerScanError::HostUnavailable);
    }
    let canonical =
        fs::canonicalize(marker_directory).map_err(|_| MarkerScanError::DirectoryUnreadable)?;
    let metadata =
        fs::symlink_metadata(marker_directory).map_err(|_| MarkerScanError::DirectoryUnreadable)?;
    if !marker_directory.is_absolute()
        || canonical != marker_directory
        || !metadata.file_type().is_dir()
        || metadata.file_type().is_symlink()
    {
        return Err(MarkerScanError::DirectoryNotCanonical);
    }

    let mut entries = fs::read_dir(marker_directory)
        .map_err(|_| MarkerScanError::DirectoryUnreadable)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| MarkerScanError::DirectoryUnreadable)?;
    entries.sort_by_key(|entry| entry.file_name());
    let mut live = Vec::new();
    let mut stale = Vec::new();
    for entry in entries {
        let marker_name =
            entry
                .file_name()
                .into_string()
                .map_err(|_| MarkerScanError::InvalidMarker {
                    marker: "<nom non UTF-8>".to_string(),
                })?;
        let pid = marker_name
            .parse::<u32>()
            .ok()
            .filter(|pid| *pid > 1)
            .ok_or_else(|| MarkerScanError::InvalidMarker {
                marker: marker_name.clone(),
            })?;
        let marker = read_marker_file(&entry.path(), &marker_name)?;
        if marker.pid != pid
            || marker.birth == 0
            || !is_valid_greffe_identity_component(&marker.instance_id)
            || !marker.name_file.is_absolute()
        {
            return Err(MarkerScanError::InvalidMarker {
                marker: marker_name,
            });
        }
        match processes.birth(pid) {
            Some(birth) if birth == marker.birth => {
                let principal = read_name_for_scan(&marker.name_file, &marker_name)?;
                live.push(LiveMarker {
                    principal,
                    instance_id: marker.instance_id,
                    pid,
                    birth,
                });
            }
            Some(_) => stale.push(StaleMarker {
                marker: marker_name,
                pid,
                instance_id: marker.instance_id,
                reason: StaleMarkerReason::BirthMismatch,
            }),
            None => stale.push(StaleMarker {
                marker: marker_name,
                pid,
                instance_id: marker.instance_id,
                reason: StaleMarkerReason::ProcessNotLive,
            }),
        }
    }
    if live.is_empty() {
        return Err(MarkerScanError::NoLiveMarker);
    }
    Ok(MarkerInventory {
        version: MARKER_INVENTORY_VERSION,
        source: MarkerSource {
            host,
            marker_directory: canonical,
        },
        observed_at,
        complete: true,
        live,
        stale,
    })
}

fn read_marker_file(path: &Path, marker_name: &str) -> Result<AgentPidMarker, MarkerScanError> {
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| MarkerScanError::InvalidMarker {
            marker: marker_name.to_string(),
        })?;
    let metadata = file
        .metadata()
        .map_err(|_| MarkerScanError::InvalidMarker {
            marker: marker_name.to_string(),
        })?;
    if !metadata.is_file() {
        return Err(MarkerScanError::UnsupportedMarkerType {
            marker: marker_name.to_string(),
        });
    }
    if metadata.len() > MAX_MARKER_BYTES {
        return Err(MarkerScanError::InvalidMarker {
            marker: marker_name.to_string(),
        });
    }
    let mut raw = String::new();
    file.read_to_string(&mut raw)
        .map_err(|_| MarkerScanError::InvalidMarker {
            marker: marker_name.to_string(),
        })?;
    serde_json::from_str(&raw).map_err(|_| MarkerScanError::InvalidMarker {
        marker: marker_name.to_string(),
    })
}

fn local_hostname() -> Result<String, MarkerScanError> {
    let mut buffer = [0_u8; 256];
    // SAFETY: le tampon de sortie est valide en mémoire pour toute la taille en octets passée à l'appel noyau, et la longueur écrite est contrôlée au retour.
    if unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) } != 0 {
        return Err(MarkerScanError::HostUnavailable);
    }
    let length = buffer
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(buffer.len());
    let host = std::str::from_utf8(&buffer[..length])
        .map_err(|_| MarkerScanError::HostUnavailable)?
        .to_string();
    if host.is_empty() || host.chars().any(char::is_control) {
        return Err(MarkerScanError::HostUnavailable);
    }
    Ok(host)
}

pub(crate) fn read_name(path: &Path) -> Option<String> {
    read_name_file(path).ok()
}

fn read_name_for_scan(path: &Path, marker_name: &str) -> Result<String, MarkerScanError> {
    read_name_file(path).map_err(|error| match error {
        NameFileReadError::UnsupportedType => MarkerScanError::UnsupportedNameFileType {
            marker: marker_name.to_string(),
        },
        NameFileReadError::Unreadable => MarkerScanError::InvalidMarker {
            marker: marker_name.to_string(),
        },
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NameFileReadError {
    UnsupportedType,
    Unreadable,
}

fn read_name_file(path: &Path) -> Result<String, NameFileReadError> {
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| NameFileReadError::Unreadable)?;
    let metadata = file.metadata().map_err(|_| NameFileReadError::Unreadable)?;
    if !metadata.is_file() {
        return Err(NameFileReadError::UnsupportedType);
    }
    if metadata.len() > MAX_MARKER_BYTES {
        return Err(NameFileReadError::Unreadable);
    }
    let mut name = String::new();
    file.read_to_string(&mut name)
        .map_err(|_| NameFileReadError::Unreadable)?;
    let name = name.trim();
    validate_agent_id(name).map_err(|_| NameFileReadError::Unreadable)?;
    Ok(name.to_string())
}

#[cfg(test)]
#[path = "mcp_identity_tests.rs"]
mod tests;

/// Session 116 : bilan d'un passage de nettoyage de l'état d'identité.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct IdentityPurge {
    pub markers: usize,
    pub names: usize,
    pub proofs: usize,
}

/// Session 116 : retire l'état d'identité des processus et instances disparus.
///
/// - Un marqueur dont le processus est mort, ou dont le PID a été recyclé
///   (naissance différente), est retiré : la résolution l'ignorait déjà, il ne
///   porte plus aucune identité vivante.
/// - Un fichier de nom (`instance-*`, `t3-identity-*`) ou une preuve
///   (`proof-*.json`) n'est retiré que s'il a plus de `min_age`, qu'aucun
///   marqueur restant ne le désigne et, pour une preuve, que son instance n'est
///   pas connectée. Une instance qui se reconnecte reçoit une preuve neuve à
///   l'enregistrement : une preuve d'instance déconnectée ne sert plus.
///
/// Les fichiers d'un autre format sont laissés intacts, et un marqueur
/// illisible aussi : ne rien supprimer qu'on ne sache relire.
/// O(marqueurs + fichiers de noms + instances connectées).
pub(crate) fn purge_stale_identity_files(
    root: &Path,
    connected_instances: &std::collections::HashSet<String>,
    min_age: std::time::Duration,
    now: std::time::SystemTime,
) -> IdentityPurge {
    purge_stale_identity_files_inner(root, connected_instances, min_age, now, true)
}

/// Variante dédiée aux workers distants : la liste `connected_instances` du maître
/// n'est pas connue localement, donc on retire uniquement les marqueurs PID morts
/// (`agent-pids/` et `delegated-pids/`) et les fichiers de noms (`instance-*`,
/// `t3-identity-*`) anciens et orphelins, sans jamais supprimer `proof-*.json`.
pub(crate) fn purge_stale_identity_files_on_worker(
    root: &Path,
    min_age: std::time::Duration,
    now: std::time::SystemTime,
) -> IdentityPurge {
    let empty = std::collections::HashSet::new();
    purge_stale_identity_files_inner(root, &empty, min_age, now, false)
}

fn purge_stale_identity_files_inner(
    root: &Path,
    connected_instances: &std::collections::HashSet<String>,
    min_age: std::time::Duration,
    now: std::time::SystemTime,
    purge_proofs: bool,
) -> IdentityPurge {
    let mut report = IdentityPurge::default();
    let mut kept_names = std::collections::HashSet::new();
    let mut kept_proofs: std::collections::HashSet<PathBuf> = connected_instances
        .iter()
        .map(|instance| credential_path(root, instance))
        .collect();
    if let Ok(entries) = fs::read_dir(root.join("agent-pids")) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(pid) = entry
                .file_name()
                .to_str()
                .and_then(|name| name.parse::<u32>().ok())
            else {
                continue;
            };
            let Ok(marker) = read_marker_file(&path, &pid.to_string()) else {
                continue;
            };
            // Une erreur d'accès au processus ne prouve pas sa disparition.
            if marker.pid != pid
                || crate::managed_process::process_matches_live(pid, marker.birth).unwrap_or(true)
            {
                kept_names.insert(marker.name_file.clone());
                kept_proofs.insert(credential_path(root, &marker.instance_id));
            } else if fs::remove_file(&path).is_ok() {
                report.markers += 1;
            }
        }
    }
    if let Ok(entries) = fs::read_dir(root.join("delegated-pids")) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(pid) = entry
                .file_name()
                .to_str()
                .and_then(|name| name.parse::<u32>().ok())
            else {
                continue;
            };
            let Ok(marker) = read_delegated_marker_file(&path) else {
                continue;
            };
            if marker.pid != pid
                || crate::managed_process::process_matches_live(pid, marker.birth).unwrap_or(true)
            {
                kept_names.insert(marker.parent_name_file.clone());
                kept_proofs.insert(credential_path(root, &marker.parent_instance_id));
            } else if fs::remove_file(&path).is_ok() {
                report.markers += 1;
            }
        }
    }
    let old_enough = |path: &Path| {
        fs::symlink_metadata(path)
            .ok()
            .filter(|metadata| metadata.is_file())
            .and_then(|metadata| metadata.modified().ok())
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age >= min_age)
    };
    if let Ok(entries) = fs::read_dir(root.join("agent-names")) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let proof = name.starts_with("proof-") && name.ends_with(".json");
            if proof && !purge_proofs {
                continue;
            }
            let identity_name = name.starts_with("instance-") || name.starts_with("t3-identity-");
            if !(proof || identity_name) || !old_enough(&path) {
                continue;
            }
            let referenced = if proof {
                kept_proofs.contains(&path)
            } else {
                kept_names.contains(&path)
            };
            if !referenced && fs::remove_file(&path).is_ok() {
                if proof {
                    report.proofs += 1;
                } else {
                    report.names += 1;
                }
            }
        }
    }
    report
}

#[cfg(test)]
mod spec116_purge_identite {
    use super::*;
    use std::time::{Duration, SystemTime};

    fn pid_disparu() -> u32 {
        let mut child = std::process::Command::new("/usr/bin/true").spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        pid
    }

    /// Un processus disparu perd son marqueur, puis son nom et sa preuve une
    /// fois assez anciens. Rien de vivant ni de connecté n'est touché, et un
    /// fichier d'un format inconnu non plus.
    #[test]
    fn spec116_seul_l_etat_des_disparus_est_retire() {
        let root = std::env::temp_dir().join(format!("bi116-{}", uuid::Uuid::new_v4()));
        crate::environment::ensure_private_directory(&root).unwrap();
        crate::environment::ensure_private_directory(&root.join("agent-names")).unwrap();
        let names = root.join("agent-names");
        let vivant = std::process::id();
        let naissance = crate::managed_process::process_birth(vivant).unwrap();
        let disparu = pid_disparu();
        let nom_vivant = names.join("instance-vivante");
        let nom_disparu = names.join("instance-disparue");
        for path in [&nom_vivant, &nom_disparu] {
            bridget_transport::fsutil::write_private_file_atomic(path, b"agent").unwrap();
        }
        let pids = root.join("agent-pids");
        write_marker(&pids, vivant, naissance, "i-vivante", &nom_vivant).unwrap();
        write_marker(&pids, disparu, 1, "i-disparue", &nom_disparu).unwrap();
        for instance in ["i-vivante", "i-disparue", "i-connectee"] {
            bridget_transport::fsutil::write_private_file_atomic(
                &credential_path(&root, instance),
                b"preuve",
            )
            .unwrap();
        }
        let inconnu = names.join("active-format-inconnu");
        bridget_transport::fsutil::write_private_file_atomic(&inconnu, b"x").unwrap();
        let connectees = std::collections::HashSet::from(["i-connectee".to_string()]);
        let sept_jours = Duration::from_secs(7 * 24 * 3600);

        // Fichiers récents : seul le marqueur du disparu part, sans délai.
        let frais = purge_stale_identity_files(&root, &connectees, sept_jours, SystemTime::now());
        assert_eq!(
            frais,
            IdentityPurge {
                markers: 1,
                names: 0,
                proofs: 0
            }
        );
        assert!(
            pids.join(vivant.to_string()).exists(),
            "le vivant garde son marqueur"
        );

        // Huit jours plus tard : nom et preuve du disparu partent aussi.
        let plus_tard = SystemTime::now() + Duration::from_secs(8 * 24 * 3600);
        let tardif = purge_stale_identity_files(&root, &connectees, sept_jours, plus_tard);
        assert_eq!(
            tardif,
            IdentityPurge {
                markers: 0,
                names: 1,
                proofs: 1
            }
        );
        assert!(nom_vivant.exists());
        assert!(!nom_disparu.exists());
        assert!(
            credential_path(&root, "i-vivante").exists(),
            "preuve d'un marqueur vivant"
        );
        assert!(
            credential_path(&root, "i-connectee").exists(),
            "preuve d'une instance connectée sans marqueur, comme un fil T3 au repos"
        );
        assert!(!credential_path(&root, "i-disparue").exists());
        assert!(inconnu.exists(), "un format inconnu n'est jamais supprimé");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn spec347_purge_retire_delegated_pids_morts_et_preserve_preuves_sur_worker() {
        let root = std::env::temp_dir().join(format!("bi347-{}", uuid::Uuid::new_v4()));
        crate::environment::ensure_private_directory(&root).unwrap();
        let names = root.join("agent-names");
        let delegated = root.join("delegated-pids");
        crate::environment::ensure_private_directory(&names).unwrap();
        crate::environment::ensure_private_directory(&delegated).unwrap();

        let vivant = std::process::id();
        let naissance = crate::managed_process::process_birth(vivant).unwrap();
        let disparu = pid_disparu();

        let nom_parent_vivant = names.join("t3-identity-parent-vivant");
        let nom_orphelin = names.join("instance-orpheline");
        for path in [&nom_parent_vivant, &nom_orphelin] {
            bridget_transport::fsutil::write_private_file_atomic(path, b"agent").unwrap();
        }
        let preuve_worker = credential_path(&root, "i-worker-sans-liste-maitre");
        bridget_transport::fsutil::write_private_file_atomic(&preuve_worker, b"preuve").unwrap();

        let live_delegated = DelegatedPidMarker {
            pid: vivant,
            birth: naissance,
            parent_instance_id: "i-parent-vivant".to_string(),
            parent_name_file: nom_parent_vivant.clone(),
            provider: "claude".to_string(),
            child_ref: "child-live".to_string(),
            owner: "owner-live".to_string(),
        };
        let dead_delegated = DelegatedPidMarker {
            pid: disparu,
            birth: 1,
            parent_instance_id: "i-parent-mort".to_string(),
            parent_name_file: nom_orphelin.clone(),
            provider: "claude".to_string(),
            child_ref: "child-dead".to_string(),
            owner: "owner-dead".to_string(),
        };
        bridget_transport::fsutil::write_private_file_atomic(
            &delegated.join(vivant.to_string()),
            serde_json::to_string(&live_delegated).unwrap().as_bytes(),
        )
        .unwrap();
        bridget_transport::fsutil::write_private_file_atomic(
            &delegated.join(disparu.to_string()),
            serde_json::to_string(&dead_delegated).unwrap().as_bytes(),
        )
        .unwrap();

        let sept_jours = Duration::from_secs(7 * 24 * 3600);
        let plus_tard = SystemTime::now() + Duration::from_secs(8 * 24 * 3600);
        let report = purge_stale_identity_files_on_worker(&root, sept_jours, plus_tard);
        assert_eq!(
            report,
            IdentityPurge {
                markers: 1,
                names: 1,
                proofs: 0
            }
        );
        assert!(delegated.join(vivant.to_string()).exists());
        assert!(!delegated.join(disparu.to_string()).exists());
        assert!(
            nom_parent_vivant.exists(),
            "le nom parent référencé par un enfant vivant est préservé"
        );
        assert!(!nom_orphelin.exists(), "le nom orphelin ancien est retiré");
        assert!(
            preuve_worker.exists(),
            "un worker distant ne supprime jamais proof-*.json"
        );
        fs::remove_dir_all(root).unwrap();
    }
}
