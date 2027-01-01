//! Session interactive sous pseudo-terminal dédié.
//!
//! Le wrapper possède un pseudo-terminal : il y lance le fournisseur avec ce
//! PTY pour terminal de contrôle, met le terminal de l'humain en mode brut,
//! relaie frappe, affichage et taille de fenêtre dans les deux sens, puis
//! restaure le terminal à la sortie. Les messages Bridget passent par ce même
//! maître (`bridget_transport::PtyTransport`). Aucun octet relayé n'est
//! interprété ni journalisé ici. Complexité : relais O(octets), une tranche
//! de tampon par sens.

use std::io::{self, IsTerminal};
use std::mem::MaybeUninit;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// Protocole publié dans la présence : nomme le canal réel, jamais tmux.
pub(crate) const PROTOCOL: &str = "claude_pty";

/// Période de la boucle de signaux (taille de fenêtre, arrêt demandé).
const SIGNAL_TICK: Duration = Duration::from_millis(50);

/// Délais bornés après perte du terminal (`SIGHUP`/EOF) ou `SIGTERM` reçu sur le wrapper :
/// évite qu'un fournisseur bloqué en fin d'arrêt ne fige le wrapper et ne verrouille `agent_id`.
const HANGUP_TERM_AFTER: Duration = Duration::from_secs(5);
const HANGUP_DETACH_AFTER: Duration = Duration::from_secs(10);
const TERM_DETACH_AFTER: Duration = Duration::from_secs(3);

const SHUTDOWN_NONE: u8 = 0;
const SHUTDOWN_HANGUP: u8 = 1;
const SHUTDOWN_TERM: u8 = 2;

/// Tranche de relais entre les deux terminaux.
const RELAY_CHUNK: usize = 16 * 1024;

pub(crate) fn check_terminal(agent_type: &str) -> Result<(), String> {
    if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        return Err(format!(
            "Ouvrez {agent_type} avec stdin et stdout sur un terminal ou utilisez bridget spawn {agent_type} pour un agent détaché."
        ));
    }
    Ok(())
}

fn os_error(context: &str) -> String {
    format!("{context}: {}", io::Error::last_os_error())
}

/// Terminal de l'humain en mode brut complet, restauré exactement une fois :
/// à la fin normale, sur signal et sur panique (`Drop`).
struct RawTerminal {
    fd: RawFd,
    original: libc::termios,
    restored: bool,
}

impl RawTerminal {
    fn enable(fd: RawFd) -> Result<Self, String> {
        let mut original = MaybeUninit::<libc::termios>::uninit();
        // SAFETY: les pointeurs passés à tcgetattr désignent des variables locales valides pendant l'appel.
        if unsafe { libc::tcgetattr(fd, original.as_mut_ptr()) } != 0 {
            return Err(os_error("lecture termios du terminal"));
        }
        // SAFETY: l'appel système précédent a retourné un succès garantissant l'initialisation complète de la structure par le noyau.
        let original = unsafe { original.assume_init() };
        let mut raw = original;
        // SAFETY: les pointeurs passés à cfmakeraw désignent des variables locales valides pendant l'appel.
        unsafe { libc::cfmakeraw(&mut raw) };
        // SAFETY: les pointeurs passés à tcsetattr désignent des variables locales valides pendant l'appel.
        if unsafe { libc::tcsetattr(fd, libc::TCSANOW, &raw) } != 0 {
            return Err(os_error("mode brut du terminal"));
        }
        Ok(Self {
            fd,
            original,
            restored: false,
        })
    }

    fn restore(&mut self) {
        if self.restored {
            return;
        }
        self.restored = true;
        // SAFETY: les pointeurs passés à tcsetattr désignent des variables locales valides pendant l'appel.
        unsafe { libc::tcsetattr(self.fd, libc::TCSANOW, &self.original) };
    }
}

impl Drop for RawTerminal {
    fn drop(&mut self) {
        self.restore();
    }
}

fn set_window_size(fd: RawFd, rows: u16, cols: u16) {
    let size = libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: les pointeurs passés à ioctl désignent des variables locales valides pendant l'appel.
    unsafe { libc::ioctl(fd, libc::TIOCSWINSZ, &size) };
}

fn open_pty() -> Result<(OwnedFd, OwnedFd), String> {
    let (mut master, mut slave) = (-1, -1);
    // SAFETY: les pointeurs passés à openpty désignent des variables locales valides pendant l'appel.
    let rc = unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if rc != 0 {
        return Err(os_error("ouverture du pseudo-terminal"));
    }
    // Ni le maître ni l'esclave d'origine ne traversent l'exec : l'enfant ne
    // reçoit que les copies posées sur son stdio (audit 097, SEC-005).
    for fd in [master, slave] {
        // SAFETY: fcntl avec une commande à argument entier ne déréférence aucun pointeur.
        if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
            return Err(os_error("FD_CLOEXEC sur le pseudo-terminal"));
        }
    }
    // SAFETY: le descripteur vient d'être ouvert avec succès (`fd >= 0`) et sa propriété unique est transférée ici.
    Ok(unsafe { (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) })
}

/// Copie `from` vers `to` jusqu'à EOF ou erreur ; retourne à l'arrêt demandé.
/// Attend qu'un descripteur soit prêt : le maître PTY devient non bloquant
/// dès que le transport de remise est ouvert (même description ouverte).
fn wait_ready(fd: RawFd, events: libc::c_short) {
    let mut poll = libc::pollfd {
        fd,
        events,
        revents: 0,
    };
    // SAFETY: `poll` est une structure pollfd locale valide ; le nombre d'éléments passé vaut 1.
    unsafe { libc::poll(&mut poll, 1, SIGNAL_TICK.as_millis() as libc::c_int) };
}

fn signal_child_group(child_pid: libc::pid_t, signal: libc::c_int) {
    if child_pid <= 0 {
        return;
    }
    // Le fournisseur a démarré son propre groupe de processus via `setsid()`.
    // SAFETY: kill ne déréférence aucun pointeur ; ses arguments sont des entiers.
    if unsafe { libc::kill(-child_pid, signal) } != 0 {
        // SAFETY: repli sur le PID direct si le groupe n'existe déjà plus.
        let _ = unsafe { libc::kill(child_pid, signal) };
    }
}

fn relay(from: RawFd, to: RawFd, stopping: Arc<AtomicBool>) {
    let mut buffer = vec![0u8; RELAY_CHUNK];
    loop {
        if stopping.load(Ordering::SeqCst) {
            return;
        }
        let mut pfd = libc::pollfd {
            fd: from,
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: `pfd` est une structure pollfd locale valide ; le nombre d'éléments vaut 1.
        let ready = unsafe { libc::poll(&mut pfd, 1, SIGNAL_TICK.as_millis() as libc::c_int) };
        if ready == 0 {
            continue;
        }
        if ready < 0 {
            if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return;
        }
        if (pfd.revents & (libc::POLLERR | libc::POLLNVAL)) != 0 {
            return;
        }
        if (pfd.revents & (libc::POLLIN | libc::POLLHUP)) == 0 {
            continue;
        }
        let read =
            // SAFETY: le tampon `buffer` est valide pour sa longueur pendant l'appel read.
            unsafe { libc::read(from, buffer.as_mut_ptr() as *mut libc::c_void, buffer.len()) };
        if read < 0 {
            let error = io::Error::last_os_error();
            if stopping.load(Ordering::SeqCst) {
                return;
            }
            match error.kind() {
                io::ErrorKind::Interrupted => continue,
                io::ErrorKind::WouldBlock => {
                    wait_ready(from, libc::POLLIN);
                    continue;
                }
                _ => return,
            }
        }
        if read == 0 {
            return;
        }
        if from == libc::STDIN_FILENO
            && buffer[..read as usize]
                .iter()
                .any(|b| matches!(b, b'\r' | b'\n' | 3))
        {
            crate::wrapper::work_source::clear(None);
        }
        let mut offset = 0usize;
        while offset < read as usize {
            // SAFETY: le descripteur est valide et tous les pointeurs de tampon/structure pointent vers des variables locales valides avec leur taille exacte.
            let written = unsafe {
                libc::write(
                    to,
                    buffer[offset..].as_ptr() as *const libc::c_void,
                    read as usize - offset,
                )
            };
            if written < 0 {
                match io::Error::last_os_error().kind() {
                    io::ErrorKind::Interrupted => continue,
                    io::ErrorKind::WouldBlock => {
                        wait_ready(to, libc::POLLOUT);
                        continue;
                    }
                    _ => return,
                }
            }
            offset += written as usize;
        }
    }
}

struct Signals(Vec<signal_hook::SigId>);

impl Drop for Signals {
    fn drop(&mut self) {
        for id in self.0.drain(..) {
            signal_hook::low_level::unregister(id);
        }
    }
}

/// Le fournisseur, son pseudo-terminal et le terminal de l'humain.
pub(crate) struct PtySession {
    master: OwnedFd,
    child: Child,
    terminal: RawTerminal,
    stopping: Arc<AtomicBool>,
    shutdown_reason: Arc<AtomicU8>,
    output_relay: Option<JoinHandle<()>>,
    signal_loop: Option<JoinHandle<()>>,
    _signals: Signals,
}

impl PtySession {
    /// Ouvre le PTY à la taille du terminal courant, lance `command` dedans
    /// comme chef de session avec ce PTY pour terminal de contrôle, puis
    /// démarre les relais. Un échec avant le retour ne laisse ni enfant ni
    /// terminal modifié.
    pub(crate) fn spawn(mut command: Command) -> Result<Self, String> {
        let stdin = libc::STDIN_FILENO;
        let stdout = libc::STDOUT_FILENO;
        let (master, slave) = open_pty()?;
        if let Some((columns, rows)) = crate::attach::terminal_geometry(stdout) {
            set_window_size(slave.as_raw_fd(), rows as u16, columns as u16);
        }
        let slave_fd = slave.as_raw_fd();
        let stdio = |fd: RawFd| -> Result<Stdio, String> {
            // SAFETY: dup ne déréférence aucun pointeur ; ses arguments sont des entiers.
            let duplicate = unsafe { libc::dup(fd) };
            if duplicate < 0 {
                return Err(os_error("dup de l'esclave PTY"));
            }
            // SAFETY: la closure `pre_exec` n'exécute que des appels POSIX async-signal-safe entre `fork` et `exec`.
            Ok(unsafe { Stdio::from_raw_fd(duplicate) })
        };
        command
            .stdin(stdio(slave_fd)?)
            .stdout(stdio(slave_fd)?)
            .stderr(stdio(slave_fd)?);
        // SAFETY: la closure `pre_exec` n'exécute que des appels POSIX async-signal-safe entre `fork` et `exec`.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() < 0 {
                    return Err(io::Error::last_os_error());
                }
                if libc::ioctl(libc::STDIN_FILENO, libc::TIOCSCTTY as _, 0) < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = command.spawn().map_err(|error| {
            format!("lancement du fournisseur dans le pseudo-terminal: {error}")
        })?;
        drop(slave);
        let terminal = RawTerminal::enable(stdin)?;

        let stopping = Arc::new(AtomicBool::new(false));
        let shutdown_reason = Arc::new(AtomicU8::new(SHUTDOWN_NONE));
        let master_fd = master.as_raw_fd();
        let input_stop = stopping.clone();
        let input_shutdown = shutdown_reason.clone();
        let child_pid = child.id() as libc::pid_t;
        thread::Builder::new()
            .name("claude-pty-input".into())
            .spawn(move || {
                relay(stdin, master_fd, input_stop.clone());
                // Le terminal de l'humain s'est fermé ou a été révoqué : le fournisseur
                // reçoit SIGHUP et le wrapper borne ensuite l'attente pour ne pas verrouiller agent_id.
                if !input_stop.load(Ordering::SeqCst) {
                    let _ = input_shutdown.compare_exchange(
                        SHUTDOWN_NONE,
                        SHUTDOWN_HANGUP,
                        Ordering::SeqCst,
                        Ordering::SeqCst,
                    );
                    signal_child_group(child_pid, libc::SIGHUP);
                }
            })
            .map_err(|error| format!("relais de saisie: {error}"))?;
        let output_stop = stopping.clone();
        let output_relay = thread::Builder::new()
            .name("claude-pty-output".into())
            .spawn(move || relay(master_fd, stdout, output_stop))
            .map_err(|error| format!("relais d'affichage: {error}"))?;

        let resized = Arc::new(AtomicBool::new(false));
        let interrupt = Arc::new(AtomicBool::new(false));
        let terminate = Arc::new(AtomicBool::new(false));
        let hangup = Arc::new(AtomicBool::new(false));
        let mut ids = Vec::new();
        for (signal, flag) in [
            (libc::SIGWINCH, &resized),
            (libc::SIGINT, &interrupt),
            (libc::SIGTERM, &terminate),
            (libc::SIGHUP, &hangup),
        ] {
            let id = signal_hook::flag::register(signal, flag.clone())
                .map_err(|error| format!("signal {signal}: {error}"))?;
            ids.push(id);
        }
        let signal_stop = stopping.clone();
        let signal_shutdown = shutdown_reason.clone();
        let signal_loop = thread::Builder::new()
            .name("claude-pty-signals".into())
            .spawn(move || {
                while !signal_stop.load(Ordering::SeqCst) {
                    if resized.swap(false, Ordering::SeqCst)
                        && let Some((columns, rows)) = crate::attach::terminal_geometry(stdout)
                    {
                        set_window_size(master_fd, rows as u16, columns as u16);
                    }
                    if interrupt.swap(false, Ordering::SeqCst) {
                        signal_child_group(child_pid, libc::SIGINT);
                    }
                    if terminate.swap(false, Ordering::SeqCst) {
                        signal_shutdown.store(SHUTDOWN_TERM, Ordering::SeqCst);
                        signal_child_group(child_pid, libc::SIGTERM);
                    }
                    if hangup.swap(false, Ordering::SeqCst) {
                        let _ = signal_shutdown.compare_exchange(
                            SHUTDOWN_NONE,
                            SHUTDOWN_HANGUP,
                            Ordering::SeqCst,
                            Ordering::SeqCst,
                        );
                        signal_child_group(child_pid, libc::SIGHUP);
                    }
                    thread::sleep(SIGNAL_TICK);
                }
            })
            .map_err(|error| format!("boucle de signaux: {error}"))?;

        Ok(Self {
            master,
            child,
            terminal,
            stopping,
            shutdown_reason,
            output_relay: Some(output_relay),
            signal_loop: Some(signal_loop),
            _signals: Signals(ids),
        })
    }

    pub(crate) fn child_id(&self) -> u32 {
        self.child.id()
    }

    pub(crate) fn master_fd(&self) -> RawFd {
        self.master.as_raw_fd()
    }

    /// Attend la fin du fournisseur, vide l'affichage restant, restaure le
    /// terminal et retourne le code de sortie à relayer. Après fermeture du
    /// terminal (`SIGHUP`/EOF) ou `SIGTERM`, l'attente reste bornée pour
    /// libérer la présence Bridget sans jamais envoyer `SIGKILL` au fournisseur.
    pub(crate) fn wait(&mut self) -> io::Result<ExitStatus> {
        let status = wait_child_bounded(
            &mut self.child,
            &self.shutdown_reason,
            HANGUP_TERM_AFTER,
            HANGUP_DETACH_AFTER,
            TERM_DETACH_AFTER,
        );
        self.stopping.store(true, Ordering::SeqCst);
        if let Some(relay) = self.output_relay.take() {
            let _ = relay.join();
        }
        if let Some(signals) = self.signal_loop.take() {
            let _ = signals.join();
        }
        self.terminal.restore();
        status
    }
}

fn wait_child_bounded(
    child: &mut Child,
    shutdown_reason: &AtomicU8,
    hangup_term_after: Duration,
    hangup_detach_after: Duration,
    term_detach_after: Duration,
) -> io::Result<ExitStatus> {
    let child_pid = child.id() as libc::pid_t;
    let mut hangup_since: Option<Instant> = None;
    let mut hangup_term_sent = false;
    let mut term_since: Option<Instant> = None;

    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        match shutdown_reason.load(Ordering::SeqCst) {
            SHUTDOWN_TERM => {
                let started = *term_since.get_or_insert_with(Instant::now);
                if started.elapsed() >= term_detach_after {
                    log::warn!(
                        "fournisseur PTY (pid {}) encore actif après SIGTERM ; détachement propre du wrapper pour libérer la présence Bridget",
                        child_pid
                    );
                    return Ok(ExitStatus::from_raw(libc::SIGTERM));
                }
            }
            SHUTDOWN_HANGUP => {
                let started = *hangup_since.get_or_insert_with(Instant::now);
                if !hangup_term_sent && started.elapsed() >= hangup_term_after {
                    signal_child_group(child_pid, libc::SIGTERM);
                    hangup_term_sent = true;
                }
                if started.elapsed() >= hangup_detach_after {
                    log::warn!(
                        "fournisseur PTY (pid {}) encore actif après fermeture du terminal ; détachement propre du wrapper pour libérer la présence Bridget",
                        child_pid
                    );
                    return Ok(ExitStatus::from_raw(libc::SIGHUP));
                }
            }
            _ => {}
        }
        thread::sleep(SIGNAL_TICK);
    }
}

impl Drop for PtySession {
    fn drop(&mut self) {
        self.stopping.store(true, Ordering::SeqCst);
        self.terminal.restore();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn le_protocole_nomme_le_canal_reel() {
        assert_eq!(PROTOCOL, "claude_pty");
        assert_ne!(PROTOCOL, "tmux");
    }

    #[test]
    fn check_terminal_refuse_un_pipe() {
        // Sous cargo test, stdin n'est pas un terminal : le refus est nommé.
        if io::stdin().is_terminal() && io::stdout().is_terminal() {
            return;
        }
        let error = check_terminal("claude").unwrap_err();
        assert!(error.contains("terminal"), "{error}");
        assert!(error.contains("bridget spawn claude"), "{error}");
    }

    #[test]
    fn le_pty_ouvert_ne_traverse_pas_l_exec() {
        let (master, slave) = open_pty().unwrap();
        for fd in [master.as_raw_fd(), slave.as_raw_fd()] {
            // SAFETY: fcntl avec une commande à argument entier ne déréférence aucun pointeur.
            let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
            assert!(
                flags >= 0 && flags & libc::FD_CLOEXEC != 0,
                "FD_CLOEXEC attendu : {flags}"
            );
        }
    }

    #[test]
    fn le_pty_ouvert_porte_la_taille_demandee() {
        let (master, slave) = open_pty().unwrap();
        set_window_size(slave.as_raw_fd(), 41, 99);
        assert_eq!(
            crate::attach::terminal_geometry(master.as_raw_fd()),
            Some((99, 41))
        );
    }

    #[test]
    fn wait_child_bounded_detache_apres_sigterm_si_enfant_bloque() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "trap '' TERM; sleep 10"])
            .spawn()
            .expect("spawn sh");
        let reason = AtomicU8::new(SHUTDOWN_TERM);
        let started = Instant::now();
        let status = wait_child_bounded(
            &mut child,
            &reason,
            Duration::from_millis(80),
            Duration::from_millis(160),
            Duration::from_millis(120),
        )
        .expect("wait_child_bounded");
        let elapsed = started.elapsed();
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(status.signal(), Some(libc::SIGTERM));
        assert!(
            elapsed < Duration::from_secs(2),
            "détachement SIGTERM trop lent: {:?}",
            elapsed
        );
    }

    #[test]
    fn wait_child_bounded_escalade_sighup_vers_sigterm_puis_detache() {
        // Enfant qui ignore SIGHUP mais accepte SIGTERM : doit sortir proprement
        // dès l'escalade sans atteindre la borne de détachement.
        let mut child = Command::new("/bin/sh")
            .args(["-c", "trap '' HUP; sleep 10"])
            .spawn()
            .expect("spawn sh");
        let reason = AtomicU8::new(SHUTDOWN_HANGUP);
        let started = Instant::now();
        let status = wait_child_bounded(
            &mut child,
            &reason,
            Duration::from_millis(80),
            Duration::from_millis(1500),
            Duration::from_millis(120),
        )
        .expect("wait_child_bounded");
        let elapsed = started.elapsed();
        assert_eq!(status.signal(), Some(libc::SIGTERM));
        assert!(
            elapsed < Duration::from_secs(1),
            "escalade SIGHUP -> SIGTERM trop lente: {:?}",
            elapsed
        );
    }

    #[test]
    fn wait_child_bounded_detache_apres_sighup_si_enfant_ignore_tout() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "trap '' HUP TERM; sleep 10"])
            .spawn()
            .expect("spawn sh");
        let reason = AtomicU8::new(SHUTDOWN_HANGUP);
        let started = Instant::now();
        let status = wait_child_bounded(
            &mut child,
            &reason,
            Duration::from_millis(60),
            Duration::from_millis(140),
            Duration::from_millis(120),
        )
        .expect("wait_child_bounded");
        let elapsed = started.elapsed();
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(status.signal(), Some(libc::SIGHUP));
        assert!(
            elapsed < Duration::from_secs(2),
            "détachement SIGHUP trop lent: {:?}",
            elapsed
        );
    }
}
