//! Activation par socket (`systemd` LISTEN_FDS sur Linux, `launchd` launch_activate_socket sur macOS).
//!
//! Pendant un redemarrage du daemon `bridget-core`, le noyau conserve la socket Unix
//! ouverte et met en file d'attente les nouvelles connexions clientes dans le backlog :
//! aucun `ECONNREFUSED` ni `ENOENT` pendant la bascule de binaire.
//! Si le processus n'est pas lance par un gestionnaire de sockets, le module retombe
//! de facon transparente sur `UnixListener::bind(&socket_path)`.

use std::os::unix::io::{FromRawFd, RawFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;

const SD_LISTEN_FDS_START: RawFd = 3;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const DEFAULT_LAUNCHD_SOCKET_NAME: &str = "BridgetSocket";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DaemonSocketSource {
    BoundPath,
    SystemdSocketActivation,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    LaunchdSocketActivation,
}

impl DaemonSocketSource {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::BoundPath => "bind_direct",
            Self::SystemdSocketActivation => "systemd_socket_activation",
            Self::LaunchdSocketActivation => "launchd_socket_activation",
        }
    }
}

pub(crate) struct AcquiredListener {
    pub listener: UnixListener,
    pub source: DaemonSocketSource,
}

impl AcquiredListener {
    /// Ne jamais supprimer le fichier socket a l'arret si le descripteur appartient
    /// a `systemd` ou `launchd` (sinon les prochaines connexions echoueraient en ENOENT).
    pub(crate) fn should_unlink_on_shutdown(&self) -> bool {
        matches!(self.source, DaemonSocketSource::BoundPath)
    }
}

/// Verifie que `fd` est bien un descripteur ouvert de famille `AF_UNIX`, puis pose `FD_CLOEXEC`.
fn validate_and_prepare_unix_fd(fd: RawFd) -> Result<(), String> {
    if fd < 0 {
        return Err("descripteur de socket negatif".into());
    }
    // SAFETY: `fcntl(F_GETFD)` ne dereference aucun pointeur ; il verifie simplement
    // que le descripteur est ouvert et retourne ses drapeaux.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    if flags < 0 {
        return Err(format!(
            "descripteur herite {fd} invalide : {}",
            std::io::Error::last_os_error()
        ));
    }
    // SAFETY: `libc::sockaddr_storage` est une structure C POD dont la mise a zero est valide.
    let mut storage: libc::sockaddr_storage = unsafe { std::mem::zeroed() };
    let mut len: libc::socklen_t = std::mem::size_of::<libc::sockaddr_storage>() as libc::socklen_t;
    // SAFETY: `storage` est initialise et `len` indique sa taille exacte.
    let rc = unsafe {
        libc::getsockname(
            fd,
            (&mut storage as *mut libc::sockaddr_storage).cast::<libc::sockaddr>(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(format!(
            "getsockname echoue sur le descripteur herite {fd} : {}",
            std::io::Error::last_os_error()
        ));
    }
    if i32::from(storage.ss_family) != libc::AF_UNIX {
        return Err(format!(
            "descripteur herite {fd} n'est pas une socket AF_UNIX (famille={})",
            storage.ss_family
        ));
    }
    // SAFETY: `fd` est valide et `FD_CLOEXEC` empeche la fuite du descripteur vers les enfants.
    let set_rc = unsafe { libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) };
    if set_rc < 0 {
        return Err(format!(
            "impossible de poser FD_CLOEXEC sur le descripteur {fd} : {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

/// Parse le protocole standard `systemd` (`LISTEN_PID` + `LISTEN_FDS`) pour un PID donne.
fn parse_systemd_listen_fd(
    listen_pid_raw: Option<&str>,
    listen_fds_raw: Option<&str>,
    current_pid: u32,
) -> Option<RawFd> {
    let pid = listen_pid_raw?.trim().parse::<u32>().ok()?;
    if pid != current_pid {
        return None;
    }
    let count = listen_fds_raw?.trim().parse::<i32>().ok()?;
    if count < 1 {
        return None;
    }
    Some(SD_LISTEN_FDS_START)
}

fn try_adopt_systemd_socket() -> Result<Option<AcquiredListener>, String> {
    let listen_pid = std::env::var("LISTEN_PID").ok();
    let listen_fds = std::env::var("LISTEN_FDS").ok();
    let fd_opt = parse_systemd_listen_fd(
        listen_pid.as_deref(),
        listen_fds.as_deref(),
        std::process::id(),
    );
    // Toujours nettoyer les variables `LISTEN_*` si presentes pour ce PID afin que
    // les processus enfants lances par le daemon n'heritent jamais de l'activation.
    if fd_opt.is_some() {
        // SAFETY: appele au demarrage du daemon avant le lancement des threads metier.
        unsafe {
            std::env::remove_var("LISTEN_PID");
            std::env::remove_var("LISTEN_FDS");
            std::env::remove_var("LISTEN_FDNAMES");
        }
    }
    let Some(fd) = fd_opt else {
        return Ok(None);
    };
    validate_and_prepare_unix_fd(fd)?;
    // SAFETY: `fd` vient d'etre valide comme socket AF_UNIX ouverte par systemd et
    // aucune autre structure Rust n'en est proprietaire.
    let listener = unsafe { UnixListener::from_raw_fd(fd) };
    Ok(Some(AcquiredListener {
        listener,
        source: DaemonSocketSource::SystemdSocketActivation,
    }))
}

#[cfg(target_os = "macos")]
fn try_adopt_launchd_socket() -> Result<Option<AcquiredListener>, String> {
    unsafe extern "C" {
        fn launch_activate_socket(
            name: *const libc::c_char,
            fds: *mut *mut libc::c_int,
            cnt: *mut libc::size_t,
        ) -> libc::c_int;
    }

    let sock_name = std::env::var("BRIDGET_LAUNCHD_SOCKET_NAME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_LAUNCHD_SOCKET_NAME.to_string());
    let Ok(c_name) = std::ffi::CString::new(sock_name) else {
        return Ok(None);
    };
    let mut fds_ptr: *mut libc::c_int = std::ptr::null_mut();
    let mut cnt: libc::size_t = 0;
    // SAFETY: `c_name` est une chaine C valide et `fds_ptr`/`cnt` sont des pointeurs
    // valides sur la pile ; libSystem alloue le tableau `fds_ptr` si rc == 0.
    let rc = unsafe { launch_activate_socket(c_name.as_ptr(), &mut fds_ptr, &mut cnt) };
    if rc != 0 {
        // ENOENT / ESRCH : processus non lance par launchd avec une socket nommee.
        if rc == libc::ENOENT || rc == libc::ESRCH {
            return Ok(None);
        }
        return Err(format!("launch_activate_socket echoue (errno={rc})"));
    }
    if fds_ptr.is_null() || cnt == 0 {
        if !fds_ptr.is_null() {
            // SAFETY: pointeur retourne par `launch_activate_socket`.
            unsafe { libc::free(fds_ptr.cast::<libc::c_void>()) };
        }
        return Ok(None);
    }
    // SAFETY: `fds_ptr` contient au moins `cnt >= 1` descripteurs valides ; on en extrait
    // le premier, ferme les eventuels doublons, puis libere le buffer avec `libc::free`.
    let fd = unsafe {
        let slice = std::slice::from_raw_parts(fds_ptr, cnt);
        let first = slice[0];
        for &extra in &slice[1..] {
            libc::close(extra);
        }
        libc::free(fds_ptr.cast::<libc::c_void>());
        first
    };
    validate_and_prepare_unix_fd(fd)?;
    // SAFETY: `fd` a ete transfere par launchd et valide comme socket AF_UNIX.
    let listener = unsafe { UnixListener::from_raw_fd(fd) };
    Ok(Some(AcquiredListener {
        listener,
        source: DaemonSocketSource::LaunchdSocketActivation,
    }))
}

#[cfg(not(target_os = "macos"))]
fn try_adopt_launchd_socket() -> Result<Option<AcquiredListener>, String> {
    Ok(None)
}

/// Acquiert le `UnixListener` du daemon :
/// 1. Tente d'abord l'adoption d'une socket activee par `systemd` (`LISTEN_FDS`).
/// 2. Sur macOS, tente l'adoption via `launchd` (`launch_activate_socket`).
/// 3. Sinon, verifie qu'aucun autre daemon n'ecoute et ouvre `UnixListener::bind(socket_path)`.
pub(crate) fn acquire_daemon_listener(socket_path: &Path) -> Result<AcquiredListener, String> {
    if let Some(adopted) = try_adopt_systemd_socket()? {
        return Ok(adopted);
    }
    if let Some(adopted) = try_adopt_launchd_socket()? {
        return Ok(adopted);
    }
    if socket_path.exists() {
        if UnixStream::connect(socket_path).is_ok() {
            return Err("socket occupée : refus de remplacer un daemon actif".into());
        }
        std::fs::remove_file(socket_path)
            .map_err(|e| format!("suppression ancienne socket impossible : {e}"))?;
    }
    if let Some(parent) = socket_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("creation dossier socket impossible : {e}"))?;
    }
    let listener = UnixListener::bind(socket_path).map_err(|e| {
        format!(
            "ouverture socket {} impossible : {e}",
            socket_path.display()
        )
    })?;
    Ok(AcquiredListener {
        listener,
        source: DaemonSocketSource::BoundPath,
    })
}

/// Genere une unite `systemd` `.socket` prete a l'emploi pour `bridget-core.service`.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn render_systemd_socket_unit(socket_path: &Path) -> String {
    format!(
        "[Unit]\n\
Description=Bridget core Unix socket (socket activation)\n\
\n\
[Socket]\n\
ListenStream={}\n\
SocketMode=0600\n\
DirectoryMode=0700\n\
Backlog=128\n\
RemoveOnStop=no\n\
\n\
[Install]\n\
WantedBy=sockets.target\n",
        socket_path.display()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::io::AsRawFd;

    #[test]
    fn lot2_parse_systemd_listen_fd_validates_pid_and_count() {
        assert_eq!(parse_systemd_listen_fd(None, Some("1"), 42), None);
        assert_eq!(parse_systemd_listen_fd(Some("99"), Some("1"), 42), None);
        assert_eq!(parse_systemd_listen_fd(Some("42"), Some("0"), 42), None);
        assert_eq!(parse_systemd_listen_fd(Some("42"), Some("-1"), 42), None);
        assert_eq!(
            parse_systemd_listen_fd(Some("42"), Some("1"), 42),
            Some(SD_LISTEN_FDS_START)
        );
        assert_eq!(
            parse_systemd_listen_fd(Some(" 42 "), Some("2"), 42),
            Some(SD_LISTEN_FDS_START)
        );
    }

    #[test]
    fn lot2_validate_unix_fd_accepts_unix_listener_and_rejects_regular_file() {
        let dir = std::env::temp_dir().join(format!(
            "bridget-lot2-sockact-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("bridget.sock");
        let acquired = acquire_daemon_listener(&sock_path).unwrap();
        assert_eq!(acquired.source, DaemonSocketSource::BoundPath);
        assert!(acquired.should_unlink_on_shutdown());
        assert!(validate_and_prepare_unix_fd(acquired.listener.as_raw_fd()).is_ok());

        // Un fichier ordinaire ne doit jamais etre accepte comme socket AF_UNIX.
        let regular = std::fs::File::create(dir.join("not-a-socket")).unwrap();
        assert!(validate_and_prepare_unix_fd(regular.as_raw_fd()).is_err());

        // Une socket adoptee via systemd ou launchd ne doit jamais etre supprimee au shutdown.
        let adopted_sim = AcquiredListener {
            listener: acquired.listener,
            source: DaemonSocketSource::SystemdSocketActivation,
        };
        assert!(!adopted_sim.should_unlink_on_shutdown());

        let unit = render_systemd_socket_unit(&sock_path);
        assert!(unit.contains("SocketMode=0600"));
        assert!(unit.contains("DirectoryMode=0700"));
        assert!(unit.contains("RemoveOnStop=no"));
        assert!(!unit.contains("PartOf=bridget-core.service"));

        drop(adopted_sim);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
