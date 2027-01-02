//! Le service tient le fil. Une fenêtre peut partir et revenir sans le relancer.
use super::{managed_adapter_environment, socket_path};
use crate::codex_interactive::{Launch, NativeTui};
use crate::environment::{ensure_private_directory, validate_state_file};
use bridget_transport::protocol::{
    AgentInfo, AttachWindow, ConnectionRole, DaemonToWrapper, PresenceMode, WrapperToDaemon,
};
use std::fs::{File, OpenOptions, TryLockError};
use std::io::{self, BufRead, IsTerminal, Read, Seek, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::net::UnixDatagram;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;

type Error = Box<dyn std::error::Error>;
const HOST: &str = "BRIDGET_TERMINAL_PARENT";

pub(crate) fn is_host() -> bool {
    // SAFETY: ces appels lisent les identifiants du processus courant.
    let (parent, session) = unsafe { (libc::getppid(), libc::getsid(0)) };
    std::env::var(HOST).ok() == Some(parent.to_string())
        && session == std::process::id() as i32
        && !io::stdout().is_terminal()
}

fn record(thread: &str) -> Result<File, Error> {
    let id = uuid::Uuid::parse_str(thread)?;
    let dir = socket_path()
        .parent()
        .ok_or("répertoire Bridget absent")?
        .join("terminal-views");
    ensure_private_directory(&dir)?;
    let path = dir.join(id.to_string());
    validate_state_file(&path, false)?;
    Ok(OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?)
}

// Une reprise concurrente ne doit jamais ouvrir deux serveurs sur le même journal.
pub(crate) fn reserve(thread: &str) -> Result<Option<File>, Error> {
    let file = record(thread)?;
    match file.try_lock() {
        Ok(()) => {
            file.set_len(0)?;
            Ok(Some(file))
        }
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(e)) => Err(e.into()),
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Binding {
    socket: Option<PathBuf>,
    agent: String,
    name: Option<String>,
    instance: String,
    state: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    managed_thread: Option<String>,
}

/// Les sessions gérées du Bureau ont déjà un pilote. Le terminal s'y abonne
/// par Bridget, sans démarrer une autre interface sur le journal fournisseur.
pub(super) struct ManagedThread {
    file: File,
    thread: String,
}

impl ManagedThread {
    fn new(file: File, thread: &str) -> Self {
        Self {
            file,
            thread: thread.to_owned(),
        }
    }

    pub(super) fn acquire(thread: &str) -> Result<Self, Error> {
        let file = reserve(thread)?.ok_or("Conversation déjà ouverte. Rejoignez son agent avec bridget attach, sans relancer le moteur.")?;
        Ok(Self::new(file, thread))
    }

    pub(super) fn bind(
        slot: &mut Option<Self>,
        transport: &dyn bridget_transport::ManagedSession,
        agent: &str,
        instance: &str,
        permanent_identity: bool,
    ) -> Result<(), Error> {
        let Some(id) = transport
            .durable_session_id()
            .filter(|id| uuid::Uuid::parse_str(id).is_ok())
        else {
            *slot = None;
            return Ok(());
        };
        let mut service = match slot.take() {
            Some(service) if service.thread == id => service,
            _ => Self::acquire(&id)?,
        };
        if service.file.metadata()?.len() == 0 {
            if permanent_identity {
                let path = super::persistent_name_path(&super::session_hash(std::slice::from_ref(
                    &service.thread,
                )));
                remember_owner(&path, agent)?;
            }
            service.publish(agent, instance)?;
        }
        *slot = Some(service);
        Ok(())
    }

    fn publish(&mut self, agent: &str, instance: &str) -> Result<(), Error> {
        bridget_core::router::validate_agent_id(agent)?;
        uuid::Uuid::parse_str(instance)?;
        let binding = Binding {
            socket: None,
            state: None,
            agent: agent.into(),
            instance: instance.into(),
            name: None,
            managed_thread: Some(self.thread.clone()),
        };
        self.file.write_all(&serde_json::to_vec(&binding)?)?;
        Ok(())
    }
}

impl Drop for ManagedThread {
    fn drop(&mut self) {
        let _ = self.file.set_len(0);
    }
}

/// Le lien entre le fil et sa fiche dure après la fermeture du service.
/// Une tâche déléguée possède sa propre autorité de reprise, sans cette liaison.
pub(super) fn remember_owner(path: &Path, agent: &str) -> Result<(), Error> {
    bridget_core::router::validate_agent_id(agent)?;
    validate_state_file(path, false)?;
    match bridget_transport::fsutil::read_bounded_regular(path, 128) {
        Ok(existing) if existing.trim() == agent => Ok(()),
        Ok(_) => {
            Err("Ce fil appartient à un autre agent. La liaison de reprise est conservée.".into())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            bridget_transport::fsutil::write_private_file_atomic(path, agent.as_bytes())?;
            Ok(())
        }
        Err(error) => Err(error.into()),
    }
}

fn matches_active_agent(row: &AgentInfo, engine: &str, id: &str, name: Option<&str>) -> bool {
    row.agent_id == id
        && name.is_none_or(|name| name == row.display_name)
        && !row.connection_id.is_empty()
        && matches!(row.state.as_str(), "connected" | "busy" | "dnd")
        && match (engine, row.transport.as_str(), row.mode.as_ref()) {
            ("codex", "codex_app_server", Some(PresenceMode::Cli))
            | ("claude", "claude_stream_json", Some(PresenceMode::Cli)) => true,
            (_, "acp", Some(PresenceMode::Acp)) => row.agent_type == engine,
            _ => false,
        }
}

/// Une identité explicitement demandée peut déjà travailler dans le Bureau.
/// L'absence de réponse du service ne permet pas de lancer un remplaçant.
pub(super) fn join_active(engine: &str, id: &str, name: Option<&str>) -> Result<bool, Error> {
    bridget_core::router::validate_agent_id(id)?;
    let socket = socket_path();
    let mut client = crate::communication::client::DaemonConnection::connect(&socket)
        .map_err(|e| e.to_string())?;
    let role = client
        .exchange(&WrapperToDaemon::RoleHandshake {
            role: ConnectionRole::Attach,
        })
        .map_err(|e| e.to_string())?;
    if !matches!(
        role,
        DaemonToWrapper::RoleAccepted {
            role: ConnectionRole::Attach
        }
    ) {
        return Err("Consultation du terminal refusée. Aucune session lancée.".into());
    }
    let DaemonToWrapper::AgentList { agents } = client
        .exchange(&WrapperToDaemon::ListAgents)
        .map_err(|e| e.to_string())?
    else {
        return Err("Annuaire indisponible. Aucune session lancée.".into());
    };
    drop(client);
    let mut rows = agents.iter().filter(|row| row.agent_id == id);
    let Some(row) = rows.next() else {
        return Ok(false);
    };
    if rows.next().is_some() || !matches_active_agent(row, engine, id, name) {
        return Err("L’identité, le moteur ou l’activité ne correspondent pas. Vérifiez la fiche dans le Bureau. Aucune session lancée.".into());
    }
    eprintln!(
        "Session partagée avec le Bureau. Ctrl+D ferme cette vue et laisse le travail en cours."
    );
    crate::attach::run(id, AttachWindow::Today, &socket)?;
    Ok(true)
}

pub(super) fn can_join_from_terminal() -> bool {
    io::stdin().is_terminal() && io::stdout().is_terminal() && !is_host()
}

/// L'adaptateur ACP ne retourne un identifiant durable qu'après négociation
/// de session/load. La session Claude est reprise par son propre pilote.
pub(super) fn restart_target(
    protocol: &str,
    durable_id: Option<String>,
    observed_resume: bool,
) -> Option<String> {
    match protocol {
        "acp" => durable_id,
        "codex_app_server" if observed_resume => durable_id,
        _ => None,
    }
}

// Le service réserve le fil avant de démarrer le moteur. Une seconde fenêtre
// peut donc trouver le verrou alors que l'inscription est encore vide.
fn await_binding(file: &mut File, limit: Duration) -> Result<Binding, Error> {
    let start = std::time::Instant::now();
    let mut bytes = Vec::new();
    let mut announced = false;
    loop {
        match file.try_lock() {
            Err(TryLockError::WouldBlock) => (),
            Err(TryLockError::Error(e)) => return Err(e.into()),
            Ok(()) => return Err("le service de ce fil est arrêté".into()),
        }
        file.rewind()?;
        bytes.clear();
        file.take(65537).read_to_end(&mut bytes)?;
        if bytes.len() > 65536 {
            return Err("inscription du terminal trop volumineuse".into());
        }
        match serde_json::from_slice(&bytes) {
            Ok(binding) => return Ok(binding),
            Err(e) if e.is_eof() => (),
            Err(_) => return Err("inscription du terminal invalide".into()),
        }
        if start.elapsed() >= limit {
            return Err("le fil est encore réservé mais sa connexion reste à confirmer. Aucune autre session lancée".into());
        }
        if !announced {
            announced = true;
            eprintln!("Ouverture déjà en cours. Connexion au même fil…");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

pub(super) struct Service {
    files: Vec<File>,
    threads: Vec<String>,
    binding_bytes: Vec<u8>,
    agent: String,
    active: Arc<AtomicBool>,
    directory: PathBuf,
}

impl Service {
    pub(super) fn publish(
        mut file: File,
        socket: &Path,
        thread: &str,
        agent: &str,
        name: Option<&str>,
        instance: &str,
        state: &Path,
        active: Arc<AtomicBool>,
    ) -> Result<Self, Error> {
        let directory = socket.parent().ok_or("serveur sans dossier")?.to_owned();
        let control = UnixDatagram::bind(directory.join("stop"))?;
        let binding = Binding {
            socket: Some(socket.into()),
            agent: agent.into(),
            name: name.map(str::to_owned),
            instance: instance.into(),
            state: Some(state.into()),
            managed_thread: None,
        };
        let binding_bytes = serde_json::to_vec(&binding)?;
        file.write_all(&binding_bytes)?;
        let service = Self {
            files: vec![file],
            threads: vec![thread.to_owned()],
            binding_bytes,
            agent: agent.to_owned(),
            active: active.clone(),
            directory,
        };
        // Une sortie explicite doit aussi fonctionner pendant la reconnexion au démon.
        control.set_read_timeout(Some(Duration::from_secs(1)))?;
        std::thread::Builder::new()
            .name("terminal-stop".into())
            .spawn(move || {
                let mut buf = [0; 2];
                while active.load(Ordering::SeqCst) {
                    match control.recv(&mut buf) {
                        Ok(1) if buf[0] == b'Q' => active.store(false, Ordering::SeqCst),
                        Err(e)
                            if !matches!(
                                e.kind(),
                                io::ErrorKind::WouldBlock
                                    | io::ErrorKind::Interrupted
                                    | io::ErrorKind::TimedOut
                            ) =>
                        {
                            break;
                        }
                        _ => {}
                    }
                }
            })?;
        // La sélection au clavier est finie. Ne garder aucun descripteur du terminal.
        let null = OpenOptions::new()
            .read(true)
            .write(true)
            .open("/dev/null")?;
        use std::os::fd::AsRawFd;
        for fd in [0, 2, 1] {
            if fd == 1 {
                writeln!(io::stdout().lock(), "{thread}")?;
            }
            // SAFETY: le descripteur source reste ouvert pendant dup2.
            if unsafe { libc::dup2(null.as_raw_fd(), fd) } < 0 {
                return Err(io::Error::last_os_error().into());
            }
        }
        Ok(service)
    }

    /// Lorsque l'utilisateur bascule vers un autre fil (/new, /resume, /fork)
    /// dans la TUI partagée, publier aussi sa vue terminale pour permettre
    /// une reconnexion ultérieure sans relancer de second serveur.
    pub(super) fn track_thread(&mut self, thread: &str) {
        if self.threads.iter().any(|existing| existing == thread)
            || uuid::Uuid::parse_str(thread).is_err()
        {
            return;
        }
        self.threads.push(thread.to_owned());
        let binding_path = super::persistent_name_path(&super::session_hash(&[thread.to_owned()]));
        let _ = remember_owner(&binding_path, &self.agent);
        if let Ok(Some(mut file)) = reserve(thread)
            && file.write_all(&self.binding_bytes).is_ok()
        {
            self.files.push(file);
        }
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        self.active.store(false, Ordering::SeqCst);
        for file in &self.files {
            let _ = file.set_len(0);
        }
        let _ = std::fs::remove_file(self.directory.join("stop"));
        let _ = std::fs::remove_file(self.directory.join("terminal"));
    }
}

pub(super) fn open(launch: &Launch, explicit: Option<&str>, binary: &str) -> Result<(), Error> {
    let mut command = Command::new(std::env::current_exe()?);
    command
        .args(std::env::args_os().skip(1))
        .stdout(Stdio::piped())
        .env(HOST, std::process::id().to_string());
    // SAFETY: setsid est sûr après fork. Le service ne reçoit pas le HUP de la fenêtre.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() < 0 {
                Err(io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    let mut child = command.spawn()?;
    let mut line = String::new();
    io::BufReader::new(child.stdout.take().ok_or("canal de démarrage absent")?)
        .read_line(&mut line)?;
    if line.is_empty() {
        return if child.wait()?.success() {
            Ok(())
        } else {
            Err("ouverture du fil interrompue".into())
        };
    }
    let thread = line.trim();
    let _ = child.try_wait();
    let mut file = record(thread)?;
    let binding = await_binding(&mut file, Duration::from_secs(35))?;
    if let Some(managed) = &binding.managed_thread {
        if managed != thread
            || uuid::Uuid::parse_str(&binding.instance).is_err()
            || explicit.is_some_and(|id| id != binding.agent)
            || binding.socket.is_some()
            || binding.state.is_some()
        {
            return Err("Identité du fil différente. La session active est conservée.".into());
        }
        if !launch.tui_args.is_empty() {
            return Err("Ce fil est déjà piloté par le Bureau. Reprenez-le sans option ni message initial, puis saisissez votre demande dans la vue partagée. Rien n’a été envoyé.".into());
        }
        let identity = super::instance_name_state_path(&socket_path(), &binding.instance);
        validate_state_file(&identity, false)?;
        if bridget_transport::fsutil::read_bounded_regular(&identity, 128)?.trim() != binding.agent
            || !matches!(file.try_lock(), Err(TryLockError::WouldBlock))
            || !join_active("codex", &binding.agent, launch.display_name.as_deref())?
        {
            return Err(
                "Le service de ce fil n’est plus confirmé. Vérifiez le Bureau avant toute reprise."
                    .into(),
            );
        }
        return Ok(());
    }
    if explicit.is_some_and(|id| id != binding.agent)
        || launch
            .display_name
            .as_ref()
            .is_some_and(|name| Some(name) != binding.name.as_ref())
    {
        return Err("identités différentes, la session active est conservée".into());
    }
    let socket = binding
        .socket
        .as_deref()
        .ok_or("adresse de reprise absente")?;
    let state = binding
        .state
        .as_deref()
        .ok_or("identité de reprise absente")?;
    let directory = socket.parent().ok_or("adresse de reprise absente")?;
    crate::environment::validate_private_directory_if_present(directory)?;
    let window = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(directory.join("terminal"))?;
    window
        .try_lock()
        .map_err(|_| "ce fil est déjà ouvert dans un terminal, le Bureau reste disponible")?;
    let env = managed_adapter_environment(&binding.instance, Some(&binding.agent), Some(state))?;
    let alive = Arc::new(AtomicBool::new(true));
    eprintln!(
        "Bridget : {}. Fermer la fenêtre laisse le fil actif. Pour arrêter, /quit.\nReprendre : bridget codex resume {thread}",
        binding.name.as_deref().unwrap_or(&binding.agent)
    );
    let mut tui = NativeTui::start(binary, launch, socket, thread, &env, alive.clone())?;
    while alive.load(Ordering::SeqCst) {
        std::thread::sleep(Duration::from_millis(80));
    }
    let quit = tui.clean_exit() && io::stdin().is_terminal();
    let result = tui.result();
    tui.close()?;
    if quit {
        UnixDatagram::unbound()?.send_to(b"Q", directory.join("stop"))?;
        let start = std::time::Instant::now();
        while start.elapsed() < Duration::from_secs(8) {
            if !directory.exists() {
                let _ = child.try_wait();
                eprintln!("Reprendre : {}", launch.resume_command(thread));
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(40));
        }
        return Err("arrêt du fil demandé, fin non confirmée".into());
    }
    let _ = child.try_wait();
    result.map_err(Into::into)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reservation() -> (File, File) {
        let path = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let host = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
            .unwrap();
        let reader = File::open(&path).unwrap();
        std::fs::remove_file(path).unwrap();
        host.try_lock().unwrap();
        (host, reader)
    }

    #[test]
    fn permanent382_restart_keeps_owner_and_rejects_rebinding() {
        let dir = std::env::temp_dir().join(format!("br382-{}", uuid::Uuid::new_v4()));
        ensure_private_directory(&dir).unwrap();
        let path = dir.join("owner");
        let agent = uuid::Uuid::new_v4().to_string();
        remember_owner(&path, &agent).unwrap();
        remember_owner(&path, &agent).unwrap();
        assert!(remember_owner(&path, &uuid::Uuid::new_v4().to_string()).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), agent);
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn permanent382_name_resolution_is_read_only_even_when_stopped() {
        use bridget_transport::protocol::DisplayNameResolution;
        use std::os::unix::net::UnixListener;
        let path = PathBuf::from("/tmp").join(format!("br-{}.sock", uuid::Uuid::new_v4()));
        let server = UnixListener::bind(&path).unwrap();
        let agent = uuid::Uuid::new_v4().to_string();
        let expected = agent.clone();
        let worker = std::thread::spawn(move || {
            for active in [true, false] {
                let (mut client, _) = server.accept().unwrap();
                client
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut reader = io::BufReader::new(client.try_clone().unwrap());
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                assert!(matches!(
                    serde_json::from_str::<WrapperToDaemon>(&line).unwrap(),
                    WrapperToDaemon::DisplayNameResolve { request }
                        if request.display_name == "Camille"
                ));
                let reply = DaemonToWrapper::DisplayNameResolved {
                    outcome: DisplayNameResolution::Found {
                        agent_id: expected.clone(),
                        active,
                    },
                };
                writeln!(client, "{}", serde_json::to_string(&reply).unwrap()).unwrap();
                assert_eq!(reader.read_line(&mut line).unwrap(), 0);
            }
        });
        for active in [true, false] {
            assert_eq!(
                super::super::resolve_display_name("Camille", &path).unwrap(),
                Some((agent.clone(), active))
            );
        }
        worker.join().unwrap();
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn permanent382_restart_requires_an_attested_session_for_each_engine() {
        let id = || Some("thread-382".to_owned());
        assert_eq!(restart_target("codex_app_server", id(), true), id());
        assert_eq!(restart_target("codex_app_server", id(), false), None);
        assert_eq!(restart_target("acp", id(), false), id());
        assert_eq!(restart_target("acp", None, true), None);
        assert_eq!(restart_target("claude_stream_json", id(), true), None);
        assert_eq!(restart_target("inconnu", id(), true), None);
    }

    #[test]
    fn permanent382_managed_view_joins_once_and_releases_after_shutdown() {
        let (host, mut reader) = reservation();
        let thread = uuid::Uuid::new_v4().to_string();
        let agent = uuid::Uuid::new_v4().to_string();
        let instance = uuid::Uuid::new_v4().to_string();
        let mut service = ManagedThread::new(host, &thread);
        service.publish(&agent, &instance).unwrap();
        for _ in 0..2 {
            let binding = await_binding(&mut reader, Duration::ZERO).unwrap();
            assert_eq!(binding.agent, agent);
            assert_eq!(binding.instance, instance);
            assert_eq!(binding.managed_thread.as_deref(), Some(thread.as_str()));
            assert!(matches!(reader.try_lock(), Err(TryLockError::WouldBlock)));
        }
        drop(service);
        assert_eq!(reader.metadata().unwrap().len(), 0);
        reader.try_lock().unwrap();
    }

    #[test]
    fn permanent382_live_views_require_matching_agent_and_observed_transport() {
        let agent = uuid::Uuid::new_v4().to_string();
        let stranger = uuid::Uuid::new_v4().to_string();
        for (engine, protocol, mode) in [
            ("codex", "codex_app_server", "cli"),
            ("claude", "claude_stream_json", "cli"),
            ("antigravity", "acp", "acp"),
        ] {
            let mut row: AgentInfo = serde_json::from_value(serde_json::json!({
                "agent_id":agent, "display_name":"Camille", "agent_type":engine,
                "connection_id":"c1", "host":"local", "transport":protocol, "mode":mode,
                "state":"busy", "last_seen_secs":0, "reconnect_count":0
            }))
            .unwrap();
            let can_join = |r: &AgentInfo| matches_active_agent(r, engine, &agent, None);
            assert!(can_join(&row));
            assert!(!matches_active_agent(&row, engine, &stranger, None));
            assert!(!matches_active_agent(&row, engine, &agent, Some("Autre")));
            row.state = "stopped".into();
            assert!(!can_join(&row));
            row.state = "connected".into();
            row.transport = "unknown".into();
            assert!(!can_join(&row));
        }
    }

    #[test]
    fn terminal_joins_during_publication() {
        let (mut host, mut reader) = reservation();
        host.write_all(b"{").unwrap();
        let publisher = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(75));
            host.write_all(br#""socket":"s","agent":"a","instance":"i","state":"d"}"#)
                .unwrap();
            host
        });
        let binding = await_binding(&mut reader, Duration::from_secs(2)).unwrap();
        assert_eq!(binding.agent, "a");
        drop(publisher.join().unwrap());
        assert!(await_binding(&mut reader, Duration::ZERO).is_err());
    }

    #[test]
    fn terminal_never_steals_a_slow_or_invalid_reservation() {
        let (mut host, mut reader) = reservation();
        assert!(await_binding(&mut reader, Duration::ZERO).is_err());
        host.write_all(b"invalid").unwrap();
        assert!(await_binding(&mut reader, Duration::ZERO).is_err());
        assert!(matches!(reader.try_lock(), Err(TryLockError::WouldBlock)));
    }
}
