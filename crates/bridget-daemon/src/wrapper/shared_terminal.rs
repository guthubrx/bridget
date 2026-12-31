//! Le service tient le fil. Une fenêtre peut partir et revenir sans le relancer.
use super::{managed_adapter_environment, socket_path};
use crate::codex_interactive::{Launch, NativeTui};
use crate::environment::{ensure_private_directory, validate_state_file};
use std::fs::{File, OpenOptions, TryLockError};
use std::io::{self, BufRead, IsTerminal, Read, Write};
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
    socket: PathBuf,
    agent: String,
    name: Option<String>,
    instance: String,
    state: PathBuf,
}

pub(super) struct Service {
    file: File,
    active: Arc<AtomicBool>,
    directory: PathBuf,
}

impl Service {
    pub(super) fn publish(
        file: File,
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
        let mut service = Self {
            file,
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
        let binding = Binding {
            socket: socket.into(),
            agent: agent.into(),
            name: name.map(str::to_owned),
            instance: instance.into(),
            state: state.into(),
        };
        serde_json::to_writer(&mut service.file, &binding)?;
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
}

impl Drop for Service {
    fn drop(&mut self) {
        self.active.store(false, Ordering::SeqCst);
        let _ = self.file.set_len(0);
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
    match file.try_lock() {
        Err(TryLockError::WouldBlock) => (),
        Err(TryLockError::Error(e)) => return Err(e.into()),
        Ok(()) => return Err("le service de ce fil est arrêté".into()),
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    let binding: Binding = serde_json::from_slice(&bytes)
        .map_err(|_| "ouverture du fil déjà en cours, reprenez-le après son inscription")?;
    if explicit.is_some_and(|id| id != binding.agent)
        || launch
            .display_name
            .as_ref()
            .is_some_and(|name| Some(name) != binding.name.as_ref())
    {
        return Err("identités différentes, la session active est conservée".into());
    }
    let directory = binding
        .socket
        .parent()
        .ok_or("adresse de reprise absente")?;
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
    let env = managed_adapter_environment(
        &binding.instance,
        Some(&binding.agent),
        Some(&binding.state),
    )?;
    let alive = Arc::new(AtomicBool::new(true));
    eprintln!(
        "Bridget : {}. Fermer la fenêtre laisse le fil actif. Pour arrêter, /quit.\nReprendre : bridget codex resume {thread}",
        binding.name.as_deref().unwrap_or(&binding.agent)
    );
    let mut tui = NativeTui::start(binary, launch, &binding.socket, thread, &env, alive.clone())?;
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
