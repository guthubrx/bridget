//! Cadrage WebSocket sur Unix du Codex local. Aucun RPC ni événement métier
//! n'est reconstruit ici : une trame texte reste ses octets d'origine.
use crate::jsonl::{MAX_DAEMON_FRAME_BYTES, connect_nonblocking};
use crate::poison::RecoverPoison;
use std::collections::VecDeque;
use std::io::{self, Write};
use std::net::Shutdown;
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tungstenite::protocol::WebSocketConfig;
use tungstenite::{
    Error, HandshakeError, Message, WebSocket, accept_with_config, client::client_with_config,
};

type Shared = Arc<Mutex<WebSocket<UnixStream>>>;
const IO_BUDGET: Duration = Duration::from_secs(3);

/// Vérifié AVANT lancement : le serveur ne doit exposer aucun contrôle dans
/// un répertoire partagé, ni écraser un chemin/symlink préexistant.
pub(crate) fn validate_private_path(path: &Path) -> io::Result<()> {
    crate::jsonl::validate_unix_socket_path(path)?;
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "socket sans répertoire privé")
        })?;
    let metadata = std::fs::symlink_metadata(parent)?;
    if !metadata.is_dir()
        || metadata.uid() != crate::fsutil::effective_uid()
        || metadata.mode() & 0o077 != 0
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "répertoire de socket Codex non privé (0700, propriétaire courant requis)",
        ));
    }
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "chemin de socket Codex déjà occupé",
        )),
    }
}

pub(crate) struct SocketLines {
    shared: Shared,
    ended: bool,
}

pub(crate) struct SocketWriter {
    shared: Shared,
    bytes: Vec<u8>,
}

fn config(maximum: usize) -> WebSocketConfig {
    WebSocketConfig::default()
        .write_buffer_size(0)
        .max_write_buffer_size(maximum + 1024)
        .max_message_size(Some(maximum))
        .max_frame_size(Some(maximum))
}

fn error(error: Error) -> io::Error {
    match error {
        Error::Io(error) => error,
        other => io::Error::new(io::ErrorKind::InvalidData, other.to_string()),
    }
}

/// L'échéance englobe connect ET l'Upgrade HTTP, même si le pair envoie
/// l'en-tête au goutte-à-goutte. Pas de connect bloquant ni de budget renouvelé.
pub(crate) fn connect(path: &Path, deadline: Instant) -> io::Result<(SocketLines, SocketWriter)> {
    let stream = connect_nonblocking(path, deadline)?;
    stream.set_nonblocking(true)?;
    let fd = stream.as_raw_fd();
    let mut result = client_with_config(
        "ws://localhost/",
        stream,
        Some(config(MAX_DAEMON_FRAME_BYTES)),
    );
    loop {
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "négociation Codex expirée",
            ));
        }
        match result {
            Ok((socket, _)) => return Ok(split(socket)),
            Err(HandshakeError::Failure(err)) => return Err(error(err)),
            Err(HandshakeError::Interrupted(handshake)) => {
                // L'Upgrade est minuscule ; attendre IN ou une courte tranche
                // évite de boucler sur POLLOUT pendant l'attente de sa réponse.
                poll(fd, libc::POLLIN, deadline)?;
                result = handshake.handshake();
            }
        }
    }
}

fn split(socket: WebSocket<UnixStream>) -> (SocketLines, SocketWriter) {
    let shared = Arc::new(Mutex::new(socket));
    (
        SocketLines {
            shared: shared.clone(),
            ended: false,
        },
        SocketWriter {
            shared,
            bytes: Vec::new(),
        },
    )
}

fn poll(fd: RawFd, events: i16, deadline: Instant) -> io::Result<()> {
    let remaining = deadline
        .checked_duration_since(Instant::now())
        .filter(|value| !value.is_zero())
        .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "budget socket Codex dépassé"))?;
    let millis = remaining.as_millis().clamp(1, 25) as i32;
    let mut descriptor = libc::pollfd {
        fd,
        events,
        revents: 0,
    };
    // SAFETY: `descriptor` est une structure pollfd locale valide ; le nombre d'éléments passé vaut 1.
    if unsafe { libc::poll(&mut descriptor, 1, millis) } < 0 {
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
    Ok(())
}

impl Iterator for SocketLines {
    type Item = io::Result<String>;

    fn next(&mut self) -> Option<Self::Item> {
        while !self.ended {
            // Socket NON bloquante : le verrou n'est jamais gardé pendant poll.
            // Le writer peut donc envoyer un RPC pendant une lecture inactive.
            let (result, fd) = {
                let mut socket = self.shared.lock().recover_poison();
                (socket.read(), socket.get_ref().as_raw_fd())
            };
            match result {
                Ok(Message::Text(text)) => return Some(Ok(text.to_string())),
                Ok(Message::Ping(_) | Message::Pong(_)) => continue,
                Ok(Message::Close(_)) | Err(Error::ConnectionClosed | Error::AlreadyClosed) => {
                    self.ended = true;
                }
                Err(Error::Io(err)) if err.kind() == io::ErrorKind::WouldBlock => {
                    if let Err(err) = poll(fd, libc::POLLIN, Instant::now() + IO_BUDGET) {
                        self.ended = true;
                        return Some(Err(err));
                    }
                }
                Err(err) => {
                    self.ended = true;
                    return Some(Err(error(err)));
                }
                _ => {
                    self.ended = true;
                    return Some(Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "Codex doit émettre une trame texte",
                    )));
                }
            }
        }
        None
    }
}

impl Write for SocketWriter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.bytes.len().saturating_add(bytes.len()) > MAX_DAEMON_FRAME_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "trame Codex trop grande",
            ));
        }
        self.bytes.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        if self.bytes.is_empty() {
            return Ok(());
        }
        let mut bytes = std::mem::take(&mut self.bytes);
        // Seul le LF de cadrage du writer JSONL est retiré, pas les espaces
        // ni les LF à l'intérieur d'un objet JSON mis en forme.
        if bytes.last() == Some(&b'\n') {
            bytes.pop();
        }
        let text =
            String::from_utf8(bytes).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        let deadline = Instant::now() + IO_BUDGET;
        let mut socket = self.shared.lock().recover_poison();
        match socket.send(Message::text(text)) {
            Ok(()) => return Ok(()),
            // tungstenite conserve les bytes en attente : NE PAS renvoyer le
            // message. Seul flush est rejoué, jusqu'à la même échéance.
            Err(Error::Io(err)) if err.kind() == io::ErrorKind::WouldBlock => {}
            Err(err) => return Err(error(err)),
        }
        loop {
            poll(socket.get_ref().as_raw_fd(), libc::POLLOUT, deadline)?;
            match socket.flush() {
                Ok(()) => return Ok(()),
                Err(Error::Io(err)) if err.kind() == io::ErrorKind::WouldBlock => {}
                Err(err) => return Err(error(err)),
            }
        }
    }
}

impl Drop for SocketWriter {
    fn drop(&mut self) {
        let socket = self.shared.lock().recover_poison();
        let _ = socket.get_ref().shutdown(Shutdown::Both);
    }
}

const MAX_PENDING_TUI_SWITCHES: usize = 64;
const TUI_PROXY_POLL_MS: i32 = 25;
const TUI_HANDSHAKE_BUDGET: Duration = Duration::from_secs(5);
const TUI_SEND_BUDGET: Duration = Duration::from_secs(10);

pub(crate) type ThreadSelectedCallback = Arc<dyn Fn(String, bool) + Send + Sync>;

/// Relais WebSocket sur socket Unix entre la TUI Codex native et le serveur
/// `codex app-server` privé. Les trames circulent octet pour octet sans aucune
/// réécriture ; seuls les appels initiés par la TUI (`thread/start`,
/// `thread/resume`, `thread/fork`) mettent à jour le fil actif côté Bridget
/// lorsque le serveur confirme `result.thread.id`.
pub(crate) struct TuiSocketProxy {
    tui_socket: PathBuf,
    stop: Arc<AtomicBool>,
    accept_handle: Option<thread::JoinHandle<()>>,
    connection_handles: Arc<Mutex<Vec<thread::JoinHandle<()>>>>,
}

impl TuiSocketProxy {
    pub(crate) fn start(
        tui_socket: &Path,
        server_socket: &Path,
        on_thread_selected: ThreadSelectedCallback,
    ) -> io::Result<Self> {
        validate_private_path(tui_socket)?;
        let listener = UnixListener::bind(tui_socket)?;
        std::fs::set_permissions(tui_socket, std::fs::Permissions::from_mode(0o600))?;
        listener.set_nonblocking(true)?;
        let stop = Arc::new(AtomicBool::new(false));
        let connection_handles: Arc<Mutex<Vec<thread::JoinHandle<()>>>> =
            Arc::new(Mutex::new(Vec::new()));
        let stop_loop = stop.clone();
        let server_path = server_socket.to_path_buf();
        let handles_loop = connection_handles.clone();
        let accept_handle = thread::Builder::new()
            .name("codex-tui-proxy".into())
            .spawn(move || {
                while !stop_loop.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((tui_stream, _)) => {
                            // Nettoyer les connexions TUI précédentes terminées.
                            {
                                let mut handles = handles_loop.lock().recover_poison();
                                let mut i = 0;
                                while i < handles.len() {
                                    if handles[i].is_finished() {
                                        let handle = handles.swap_remove(i);
                                        let _ = handle.join();
                                    } else {
                                        i += 1;
                                    }
                                }
                            }
                            let server_path = server_path.clone();
                            let stop_conn = stop_loop.clone();
                            let callback = on_thread_selected.clone();
                            if let Ok(handle) = thread::Builder::new()
                                .name("codex-tui-conn".into())
                                .spawn(move || {
                                    bridge_tui_connection(
                                        tui_stream,
                                        &server_path,
                                        &stop_conn,
                                        &callback,
                                    );
                                })
                            {
                                handles_loop.lock().recover_poison().push(handle);
                            }
                        }
                        Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                            let _ = poll(
                                listener.as_raw_fd(),
                                libc::POLLIN,
                                Instant::now() + Duration::from_millis(TUI_PROXY_POLL_MS as u64),
                            );
                        }
                        Err(_) => break,
                    }
                }
            })?;
        Ok(Self {
            tui_socket: tui_socket.to_path_buf(),
            stop,
            accept_handle: Some(accept_handle),
            connection_handles,
        })
    }

    pub(crate) fn stop(mut self) {
        self.shutdown_inner();
    }

    fn shutdown_inner(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = self.accept_handle.take() {
            let _ = handle.join();
        }
        let handles: Vec<_> = {
            let mut guard = self.connection_handles.lock().recover_poison();
            std::mem::take(&mut *guard)
        };
        for handle in handles {
            let _ = handle.join();
        }
        let _ = std::fs::remove_file(&self.tui_socket);
    }
}

impl Drop for TuiSocketProxy {
    fn drop(&mut self) {
        self.shutdown_inner();
    }
}

fn accept_tui_ws(
    stream: UnixStream,
    stop: &AtomicBool,
    deadline: Instant,
) -> io::Result<WebSocket<UnixStream>> {
    stream.set_nonblocking(true)?;
    let fd = stream.as_raw_fd();
    let mut result = accept_with_config(stream, Some(config(MAX_DAEMON_FRAME_BYTES)));
    loop {
        if stop.load(Ordering::SeqCst) || Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "négociation TUI Codex expirée",
            ));
        }
        match result {
            Ok(socket) => return Ok(socket),
            Err(HandshakeError::Failure(err)) => return Err(error(err)),
            Err(HandshakeError::Interrupted(handshake)) => {
                poll(fd, libc::POLLIN | libc::POLLOUT, deadline)?;
                result = handshake.handshake();
            }
        }
    }
}

fn connect_server_ws(
    path: &Path,
    stop: &AtomicBool,
    deadline: Instant,
) -> io::Result<WebSocket<UnixStream>> {
    let stream = connect_nonblocking(path, deadline)?;
    stream.set_nonblocking(true)?;
    let fd = stream.as_raw_fd();
    let mut result = client_with_config(
        "ws://localhost/",
        stream,
        Some(config(MAX_DAEMON_FRAME_BYTES)),
    );
    loop {
        if stop.load(Ordering::SeqCst) || Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "négociation serveur Codex expirée",
            ));
        }
        match result {
            Ok((socket, _)) => return Ok(socket),
            Err(HandshakeError::Failure(err)) => return Err(error(err)),
            Err(HandshakeError::Interrupted(handshake)) => {
                poll(fd, libc::POLLIN, deadline)?;
                result = handshake.handshake();
            }
        }
    }
}

fn send_ws_message(
    socket: &mut WebSocket<UnixStream>,
    message: Message,
    stop: &AtomicBool,
) -> io::Result<()> {
    let deadline = Instant::now() + TUI_SEND_BUDGET;
    match socket.send(message) {
        Ok(()) => return Ok(()),
        Err(Error::Io(err)) if err.kind() == io::ErrorKind::WouldBlock => {}
        Err(err) => return Err(error(err)),
    }
    let fd = socket.get_ref().as_raw_fd();
    loop {
        if stop.load(Ordering::SeqCst) {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "relais TUI arrêté",
            ));
        }
        poll(fd, libc::POLLOUT, deadline)?;
        match socket.flush() {
            Ok(()) => return Ok(()),
            Err(Error::Io(err)) if err.kind() == io::ErrorKind::WouldBlock => {}
            Err(err) => return Err(error(err)),
        }
    }
}

fn inspect_tui_thread_request(text: &str, pending_switches: &mut VecDeque<(String, bool)>) {
    if !text.contains("thread/") {
        return;
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
        return;
    };
    let Some(method) = value.get("method").and_then(serde_json::Value::as_str) else {
        return;
    };
    if !matches!(method, "thread/start" | "thread/resume" | "thread/fork") {
        return;
    }
    let Some(id) = value.get("id").filter(|id| !id.is_null()) else {
        return;
    };
    if let Ok(key) = serde_json::to_string(id) {
        if pending_switches.len() >= MAX_PENDING_TUI_SWITCHES {
            pending_switches.pop_front();
        }
        pending_switches.push_back((key, method == "thread/start"));
    }
}

fn inspect_server_thread_response(
    text: &str,
    pending_switches: &mut VecDeque<(String, bool)>,
) -> Option<(String, bool)> {
    if pending_switches.is_empty() {
        return None;
    }
    let value = serde_json::from_str::<serde_json::Value>(text).ok()?;
    let id = value.get("id").filter(|id| !id.is_null())?;
    let key = serde_json::to_string(id).ok()?;
    let pos = pending_switches
        .iter()
        .position(|(entry, _)| entry == &key)?;
    let (_, created) = pending_switches.remove(pos)?;
    let thread_id = value
        .pointer("/result/thread/id")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty() && !id.chars().any(char::is_control))?;
    Some((thread_id.to_owned(), created))
}

fn bridge_tui_connection(
    tui_stream: UnixStream,
    server_socket: &Path,
    stop: &AtomicBool,
    on_thread_selected: &ThreadSelectedCallback,
) {
    let deadline = Instant::now() + TUI_HANDSHAKE_BUDGET;
    let Ok(mut tui_ws) = accept_tui_ws(tui_stream, stop, deadline) else {
        return;
    };
    let Ok(mut server_ws) = connect_server_ws(server_socket, stop, deadline) else {
        let _ = tui_ws.close(None);
        return;
    };
    let mut pending_switches = VecDeque::new();
    let tui_fd = tui_ws.get_ref().as_raw_fd();
    let server_fd = server_ws.get_ref().as_raw_fd();
    while !stop.load(Ordering::SeqCst) {
        // Drainer toute trame déjà disponible (tampon tungstenite ou noyau).
        let mut closed = false;
        loop {
            match tui_ws.read() {
                Ok(msg) => {
                    if let Message::Text(ref text) = msg {
                        inspect_tui_thread_request(text, &mut pending_switches);
                    }
                    let is_close = matches!(msg, Message::Close(_));
                    if send_ws_message(&mut server_ws, msg, stop).is_err() || is_close {
                        closed = true;
                        break;
                    }
                }
                Err(Error::Io(err)) if err.kind() == io::ErrorKind::WouldBlock => break,
                Err(_) => {
                    closed = true;
                    break;
                }
            }
        }
        if closed {
            break;
        }
        loop {
            match server_ws.read() {
                Ok(msg) => {
                    if let Message::Text(ref text) = msg
                        && let Some((thread_id, created)) =
                            inspect_server_thread_response(text, &mut pending_switches)
                    {
                        on_thread_selected(thread_id, created);
                    }
                    let is_close = matches!(msg, Message::Close(_));
                    if send_ws_message(&mut tui_ws, msg, stop).is_err() || is_close {
                        closed = true;
                        break;
                    }
                }
                Err(Error::Io(err)) if err.kind() == io::ErrorKind::WouldBlock => break,
                Err(_) => {
                    closed = true;
                    break;
                }
            }
        }
        if closed {
            break;
        }
        let mut fds = [
            libc::pollfd {
                fd: tui_fd,
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: server_fd,
                events: libc::POLLIN,
                revents: 0,
            },
        ];
        // SAFETY: `fds` est un tableau local valide de 2 structures pollfd.
        let rc = unsafe { libc::poll(fds.as_mut_ptr(), 2, TUI_PROXY_POLL_MS) };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.kind() != io::ErrorKind::Interrupted {
                break;
            }
        }
    }
    let _ = tui_ws.get_ref().shutdown(Shutdown::Both);
    let _ = server_ws.get_ref().shutdown(Shutdown::Both);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::DirBuilderExt;
    use std::os::unix::net::UnixListener;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::mpsc;
    use std::thread;
    use tungstenite::protocol::Role;

    #[test]
    fn socket_privee_refuse_parent_public_lien_meme_pendant_et_chemin_long() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let root = Path::new("/tmp").join(format!("b90-private-{}", std::process::id()));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&root)
            .unwrap();
        let socket = root.join("s");
        assert!(validate_private_path(&socket).is_ok());
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            validate_private_path(&socket).unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        symlink(root.join("absent"), &socket).unwrap();
        assert_eq!(
            validate_private_path(&socket).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(
            validate_private_path(&root.join("x".repeat(120)))
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidInput
        );
        std::fs::remove_file(socket).unwrap();
        std::fs::remove_dir(root).unwrap();
    }

    #[test]
    fn upgrade_reel_et_budget_du_pair_silencieux() {
        static SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let root = Path::new("/tmp").join(format!(
            "b90ws-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&root)
            .unwrap();
        // /tmp court : le TMPDIR macOS peut dépasser SUN_LEN.
        let path = root.join("s");
        let listener = UnixListener::bind(&path).unwrap();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut ws = tungstenite::accept(stream).unwrap();
            ws.send(Message::text("{ \"event\": 1 }")).unwrap();
        });
        let (mut reader, writer) = connect(&path, Instant::now() + Duration::from_secs(2)).unwrap();
        assert_eq!(reader.next().unwrap().unwrap(), "{ \"event\": 1 }");
        drop(writer);
        server.join().unwrap();
        std::fs::remove_file(&path).unwrap();
        let listener = UnixListener::bind(&path).unwrap();
        let (release, held) = mpsc::channel();
        let server = thread::spawn(move || {
            let (_stream, _) = listener.accept().unwrap();
            held.recv_timeout(Duration::from_secs(3)).unwrap();
        });
        let deadline = Instant::now() + Duration::from_millis(100);
        assert!(
            matches!(connect(&path, deadline), Err(err) if err.kind() == io::ErrorKind::TimedOut)
        );
        release.send(()).unwrap();
        server.join().unwrap();
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(root).unwrap();
    }

    fn pair(maximum: usize) -> (SocketLines, SocketWriter, WebSocket<UnixStream>) {
        let (left, right) = UnixStream::pair().unwrap();
        left.set_nonblocking(true).unwrap();
        right
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let (reader, writer) = split(WebSocket::from_raw_socket(
            left,
            Role::Client,
            Some(config(maximum)),
        ));
        (
            reader,
            writer,
            WebSocket::from_raw_socket(right, Role::Server, None),
        )
    }

    #[test]
    fn lecture_inactive_ne_bloque_pas_le_rpc_et_raw_reste_exact() {
        let (mut reader, mut writer, mut server) = pair(4096);
        let (tx, rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            tx.send(reader.next().unwrap().unwrap()).unwrap();
        });
        let rpc = "{  \"id\":1,\"method\":\"ping\" }";
        writeln!(writer, "{rpc}").unwrap();
        writer.flush().unwrap();
        assert_eq!(server.read().unwrap().into_text().unwrap(), rpc);
        let raw = "{ \"method\": \"future/event\",\n \"params\": {\"future\":42}  }";
        server.send(Message::text(raw)).unwrap();
        // Mutation : ré-sérialiser le JSON fait échouer cet oracle d'octets.
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(2)).unwrap().as_bytes(),
            raw.as_bytes()
        );
        worker.join().unwrap();
    }

    #[test]
    fn borne_et_binaire_sont_refuses_sans_troncature() {
        let (mut reader, _writer, mut server) = pair(64);
        server.send(Message::text("x".repeat(65))).unwrap();
        assert_eq!(
            reader.next().unwrap().unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        assert!(reader.next().is_none());
        let (mut reader, _writer, mut server) = pair(64);
        server.send(Message::Binary(vec![1, 2, 3].into())).unwrap();
        assert_eq!(
            reader.next().unwrap().unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }

    #[test]
    fn fermeture_writer_reveille_la_lecture_sans_attendre_un_evenement() {
        let (mut reader, writer, _server) = pair(64);
        let (tx, rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            tx.send(reader.next()).unwrap();
        });
        drop(writer);
        assert!(rx.recv_timeout(Duration::from_secs(2)).is_ok());
        worker.join().unwrap();
    }

    #[test]
    fn tui_proxy_suit_uniquement_les_changements_de_fil_inities_par_la_tui() {
        static SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let root = Path::new("/tmp").join(format!(
            "b90proxy-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&root)
            .unwrap();
        let server_path = root.join("s.sock");
        let tui_path = root.join("tui.sock");
        let listener = UnixListener::bind(&server_path).unwrap();
        let (selected_tx, selected_rx) = mpsc::channel::<String>();
        let proxy = TuiSocketProxy::start(
            &tui_path,
            &server_path,
            Arc::new(move |thread_id, _| {
                let _ = selected_tx.send(thread_id);
            }),
        )
        .unwrap();

        let server = thread::spawn(move || {
            // Deux connexions séquentielles pour prouver la reconnexion TUI.
            for expected_thread in [
                "01a2d2ab-23a4-72c3-badf-a52fad7eda94",
                "01a2d3cc-0000-7000-8000-000000000002",
            ] {
                let (stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut ws = tungstenite::accept(stream).unwrap();
                // 1. Notification serveur d'un sous-agent interne : ne doit PAS
                // déclencher de changement de fil.
                ws.send(Message::text(
                    r#"{"method":"thread/started","params":{"thread":{"id":"subagent-thread-999"}}}"#,
                ))
                .unwrap();
                // 2. Requête TUI thread/resume (ou thread/fork) relayée intacte.
                let req = ws.read().unwrap().into_text().unwrap();
                let parsed: serde_json::Value = serde_json::from_str(&req).unwrap();
                assert!(matches!(
                    parsed["method"].as_str(),
                    Some("thread/resume" | "thread/fork")
                ));
                let reply = serde_json::json!({
                    "id": parsed["id"],
                    "result": { "thread": { "id": expected_thread } }
                })
                .to_string();
                ws.send(Message::text(reply)).unwrap();
                let _ = ws.close(None);
            }
        });

        for (method, req_id, expected_thread) in [
            ("thread/resume", 42, "01a2d2ab-23a4-72c3-badf-a52fad7eda94"),
            ("thread/fork", 43, "01a2d3cc-0000-7000-8000-000000000002"),
        ] {
            let (mut reader, mut writer) =
                connect(&tui_path, Instant::now() + Duration::from_secs(3)).unwrap();
            // Lire la notification sous-agent et vérifier qu'aucun changement
            // de fil n'a été déclenché.
            let notif = reader.next().unwrap().unwrap();
            assert!(notif.contains("subagent-thread-999"));
            assert!(
                selected_rx.recv_timeout(Duration::from_millis(80)).is_err(),
                "un sous-agent interne ne doit jamais détourner selected_thread"
            );
            let raw_req = format!(
                "{{\"id\":{req_id},\"method\":\"{method}\",\"params\":{{\"threadId\":\"{expected_thread}\"}}}}"
            );
            writeln!(writer, "{raw_req}").unwrap();
            writer.flush().unwrap();
            let reply = reader.next().unwrap().unwrap();
            assert!(reply.contains(expected_thread));
            assert_eq!(
                selected_rx.recv_timeout(Duration::from_secs(2)).unwrap(),
                expected_thread
            );
            drop(writer);
        }

        server.join().unwrap();
        proxy.stop();
        assert!(
            std::fs::symlink_metadata(&tui_path).is_err(),
            "tui.sock doit être supprimé à l'arrêt du relais"
        );
        std::fs::remove_file(&server_path).unwrap();
        std::fs::remove_dir(&root).unwrap();
    }
}
