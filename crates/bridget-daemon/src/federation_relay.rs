//! Relais fédéré multiplexé (BRMX v1) sur un unique canal SSH persistant.
//!
//! Remplace le modèle à plusieurs processus par connexion (`socat` + `bash` +
//! `python3` + `ssh` + `socat` distant) par une boucle `poll(2)` non bloquante
//! à un seul fil par extrémité, avec contrôle de flux par crédit par flux
//! (`WINDOW`) afin qu'un client lent ne bloque jamais les autres flux.

use std::collections::{HashMap, VecDeque};
use std::io::{self, ErrorKind, Read, Write};
use std::net::Shutdown;
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const BANNER: &[u8; 8] = b"BRMX0001";
const FRAME_HEADER_LEN: usize = 9;
const MAX_CHUNK: usize = 16 * 1024;
const MAX_FRAME_LEN: usize = 64 * 1024;
const INITIAL_WINDOW: u32 = 256 * 1024;
const WINDOW_ACK_THRESHOLD: u32 = 64 * 1024;
const MUX_OUT_HIGH_WATER: usize = 4 * 1024 * 1024;
const MAX_MUX_OUT_BYTES: usize = MUX_OUT_HIGH_WATER * 2;
const MAX_CTRL_FRAMES: usize = 4096;
const MAX_CONCURRENT_STREAMS: usize = 1024;
const PING_INTERVAL: Duration = Duration::from_secs(15);
const PONG_TIMEOUT: Duration = Duration::from_secs(45);
// Tant que le tunnel ne s'est pas identifié, ne garder que des descripteurs,
// jamais des commandes. Laisser de la place aux autres fichiers du relais.
const MAX_CONNECTING: usize = MAX_CONCURRENT_STREAMS / 4;
const CONNECTING_TIMEOUT: Duration = Duration::from_secs(5);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(25);
const POLL_SLICE_MS: i32 = 500;

/// Tours de boucle, tous moteurs confondus : repère d'une boucle à vide.
#[cfg(test)]
static POLL_ROUNDS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

const FRAME_OPEN: u8 = 1;
const FRAME_DATA: u8 = 2;
const FRAME_WINDOW: u8 = 3;
const FRAME_EOF: u8 = 4;
const FRAME_CLOSE: u8 = 5;
const FRAME_PING: u8 = 6;
const FRAME_PONG: u8 = 7;

static SHUTDOWN_REQUESTED: AtomicBool = AtomicBool::new(false);

extern "C" fn handle_shutdown_signal(_sig: libc::c_int) {
    SHUTDOWN_REQUESTED.store(true, Ordering::SeqCst);
}

fn install_signal_handlers() {
    // SAFETY: `SIG_IGN` pour `SIGPIPE` et un gestionnaire atomique minimal pour
    // `SIGTERM`/`SIGINT` respectent strictement les exigences async-signal-safe.
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        libc::signal(
            libc::SIGTERM,
            handle_shutdown_signal as *const () as libc::sighandler_t,
        );
        libc::signal(
            libc::SIGINT,
            handle_shutdown_signal as *const () as libc::sighandler_t,
        );
    }
}

fn set_nonblocking(fd: RawFd) -> io::Result<()> {
    // SAFETY: `fcntl` sur un descripteur vivant détenu par l'appelant.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: ajout atomique de `O_NONBLOCK` sur le descripteur valide.
    if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn set_cloexec(fd: RawFd) -> io::Result<()> {
    // SAFETY: `fcntl` sur un descripteur vivant détenu par l'appelant.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    if flags < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: positionne `FD_CLOEXEC` pour éviter toute fuite vers les sous-processus.
    if unsafe { libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn read_fd_nonblocking(fd: RawFd, buf: &mut [u8]) -> io::Result<usize> {
    loop {
        // SAFETY: `fd` est valide et `buf` pointe sur un tampon mutable de taille `buf.len()`.
        let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
        if n >= 0 {
            return Ok(n as usize);
        }
        let err = io::Error::last_os_error();
        if err.kind() == ErrorKind::Interrupted {
            continue;
        }
        return Err(err);
    }
}

fn write_fd_nonblocking(fd: RawFd, buf: &[u8]) -> io::Result<usize> {
    loop {
        // SAFETY: `fd` est valide et `buf` pointe sur un tampon lisible de taille `buf.len()`.
        let n = unsafe { libc::write(fd, buf.as_ptr().cast(), buf.len()) };
        if n >= 0 {
            return Ok(n as usize);
        }
        let err = io::Error::last_os_error();
        if err.kind() == ErrorKind::Interrupted {
            continue;
        }
        return Err(err);
    }
}

fn connect_unix_local(path: &Path) -> io::Result<UnixStream> {
    let stream = UnixStream::connect(path)?;
    set_cloexec(stream.as_raw_fd())?;
    stream.set_nonblocking(true)?;
    Ok(stream)
}

fn bind_private_unix_listener(socket_path: &Path) -> io::Result<(UnixListener, (u64, u64))> {
    if socket_path.exists() {
        let meta = std::fs::symlink_metadata(socket_path)?;
        if meta.file_type().is_symlink() {
            return Err(io::Error::new(
                ErrorKind::PermissionDenied,
                "lien symbolique interdit sur le chemin de socket",
            ));
        }
        // Si une instance écoute encore, refuser plutôt que voler sa socket.
        if UnixStream::connect(socket_path).is_ok() {
            return Err(io::Error::new(
                ErrorKind::AddrInUse,
                "socket locale déjà active",
            ));
        }
        std::fs::remove_file(socket_path)?;
    }

    // SAFETY: `umask(0o177)` force la création atomique de la socket en mode 0600,
    // puis restaure immédiatement le masque précédent.
    let listener = unsafe {
        let prev = libc::umask(0o177);
        let bound = UnixListener::bind(socket_path);
        libc::umask(prev);
        bound
    }?;
    std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(0o600))?;
    set_cloexec(listener.as_raw_fd())?;
    listener.set_nonblocking(true)?;
    let meta = std::fs::symlink_metadata(socket_path)?;
    Ok((listener, (meta.dev(), meta.ino())))
}

fn cleanup_bound_socket(socket_path: &Path, expected_dev_ino: (u64, u64)) {
    if let Ok(meta) = std::fs::symlink_metadata(socket_path)
        && !meta.file_type().is_symlink()
        && (meta.dev(), meta.ino()) == expected_dev_ino
    {
        let _ = std::fs::remove_file(socket_path);
    }
}

struct StreamState {
    stream: UnixStream,
    to_socket: VecDeque<u8>,
    peer_eof: bool,
    local_write_shutdown: bool,
    local_eof_sent: bool,
    send_window: u32,
    unacked_consumed: u32,
}

impl StreamState {
    fn new(stream: UnixStream) -> Self {
        Self {
            stream,
            to_socket: VecDeque::new(),
            peer_eof: false,
            local_write_shutdown: false,
            local_eof_sent: false,
            send_window: INITIAL_WINDOW,
            unacked_consumed: 0,
        }
    }

    fn is_fully_closed(&self) -> bool {
        self.local_eof_sent && self.local_write_shutdown && self.to_socket.is_empty()
    }
}

enum RelayRole<'a> {
    Client {
        listener: &'a UnixListener,
        next_stream_id: u32,
        ping_interval: Duration,
        pong_timeout: Duration,
    },
    Server {
        target_socket: &'a Path,
    },
}

struct MuxEngine<'a> {
    role: RelayRole<'a>,
    mux_rx_fd: RawFd,
    mux_tx_fd: RawFd,
    mux_in: Vec<u8>,
    /// Trame (ou bannière) en cours d'écriture sur `mux_tx_fd` pour ne jamais
    /// couper une trame BRMX au milieu de son envoi.
    mux_out: VecDeque<u8>,
    /// Trames de contrôle prioritaires (PING, PONG, WINDOW, OPEN) qui passent
    /// devant la file de données volumineuses dès la prochaine frontière de trame.
    mux_out_ctrl: VecDeque<Vec<u8>>,
    /// Trames ordonnées par flux (DATA, EOF, CLOSE) afin qu'un EOF/CLOSE ne
    /// double jamais les données de son propre flux.
    mux_out_data: VecDeque<Vec<u8>>,
    mux_out_queued_bytes: usize,
    ping_queued: bool,
    handshake_received: bool,
    connecting: VecDeque<(Instant, UnixStream)>,
    accept_after: Instant,
    expired: usize,
    refused: usize,
    started_at: Instant,
    last_ping_sent: Instant,
    last_peer_rx: Instant,
    last_pong_received: Instant,
    ping_seq: u32,
    streams: HashMap<u32, StreamState>,
}

impl<'a> MuxEngine<'a> {
    fn new(role: RelayRole<'a>, mux_rx_fd: RawFd, mux_tx_fd: RawFd) -> Self {
        let now = Instant::now();
        let mut mux_out = VecDeque::with_capacity(64 * 1024);
        mux_out.extend(BANNER);
        Self {
            role,
            mux_rx_fd,
            mux_tx_fd,
            mux_in: Vec::with_capacity(64 * 1024),
            mux_out,
            mux_out_ctrl: VecDeque::new(),
            mux_out_data: VecDeque::new(),
            mux_out_queued_bytes: 0,
            ping_queued: false,
            handshake_received: false,
            connecting: VecDeque::new(),
            accept_after: now,
            expired: 0,
            refused: 0,
            started_at: now,
            last_ping_sent: now,
            last_peer_rx: now,
            last_pong_received: now,
            ping_seq: 0,
            streams: HashMap::new(),
        }
    }

    fn mux_out_pending_len(&self) -> usize {
        self.mux_out.len().saturating_add(self.mux_out_queued_bytes)
    }

    fn has_mux_out(&self) -> bool {
        !self.mux_out.is_empty() || !self.mux_out_ctrl.is_empty() || !self.mux_out_data.is_empty()
    }

    fn check_mux_out_bounds(&self) -> io::Result<()> {
        if self.mux_out_ctrl.len() > MAX_CTRL_FRAMES
            || self.mux_out_pending_len() > MAX_MUX_OUT_BYTES
        {
            return Err(io::Error::new(
                ErrorKind::WriteZero,
                "file de sortie mux saturée",
            ));
        }
        Ok(())
    }

    fn enqueue_frame(&mut self, kind: u8, stream_id: u32, payload: &[u8]) {
        if kind == FRAME_PING {
            if self.ping_queued {
                return;
            }
            self.ping_queued = true;
        }
        let mut frame = Vec::with_capacity(FRAME_HEADER_LEN + payload.len());
        frame.push(kind);
        frame.extend_from_slice(&stream_id.to_be_bytes());
        frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        if !payload.is_empty() {
            frame.extend_from_slice(payload);
        }
        self.mux_out_queued_bytes = self.mux_out_queued_bytes.saturating_add(frame.len());
        if matches!(kind, FRAME_PING | FRAME_PONG | FRAME_WINDOW | FRAME_OPEN) {
            self.mux_out_ctrl.push_back(frame);
        } else {
            self.mux_out_data.push_back(frame);
        }
    }

    fn promote_next_mux_frame(&mut self) -> bool {
        if !self.mux_out.is_empty() {
            return true;
        }
        let next = self
            .mux_out_ctrl
            .pop_front()
            .or_else(|| self.mux_out_data.pop_front());
        let Some(frame) = next else {
            return false;
        };
        if frame.first().copied() == Some(FRAME_PING) {
            self.ping_queued = false;
        }
        self.mux_out_queued_bytes = self.mux_out_queued_bytes.saturating_sub(frame.len());
        self.mux_out.extend(frame);
        true
    }

    fn enqueue_window(&mut self, stream_id: u32, delta: u32) {
        if delta > 0 {
            self.enqueue_frame(FRAME_WINDOW, stream_id, &delta.to_be_bytes());
        }
    }

    fn flush_mux_out(&mut self) -> io::Result<()> {
        while self.promote_next_mux_frame() {
            let (front, _) = self.mux_out.as_slices();
            if front.is_empty() {
                self.mux_out.make_contiguous();
                continue;
            }
            match write_fd_nonblocking(self.mux_tx_fd, front) {
                Ok(0) => {
                    return Err(io::Error::new(
                        ErrorKind::WriteZero,
                        "canal mux fermé en écriture",
                    ));
                }
                Ok(n) => {
                    self.mux_out.drain(..n);
                }
                Err(err) if err.kind() == ErrorKind::WouldBlock => break,
                Err(err) => return Err(err),
            }
        }
        Ok(())
    }

    fn read_mux_in(&mut self) -> io::Result<bool> {
        let mut scratch = [0u8; 32 * 1024];
        loop {
            match read_fd_nonblocking(self.mux_rx_fd, &mut scratch) {
                Ok(0) => return Ok(false),
                Ok(n) => {
                    self.mux_in.extend_from_slice(&scratch[..n]);
                    if self.mux_in.len() >= 128 * 1024 {
                        break;
                    }
                }
                Err(err) if err.kind() == ErrorKind::WouldBlock => break,
                Err(err) => return Err(err),
            }
        }
        self.process_mux_frames()?;
        Ok(true)
    }

    fn process_mux_frames(&mut self) -> io::Result<()> {
        let mut cursor = 0usize;
        let opening = !self.handshake_received;
        if opening {
            if self.mux_in.len() < BANNER.len() {
                return Ok(());
            }
            if &self.mux_in[..BANNER.len()] != BANNER {
                return Err(io::Error::new(
                    ErrorKind::InvalidData,
                    "bannière BRMX0001 invalide sur le tunnel",
                ));
            }
            let now = Instant::now();
            self.handshake_received = true;
            self.last_ping_sent = now;
            self.last_peer_rx = now;
            self.last_pong_received = now;
            cursor = BANNER.len();
        }

        while self.mux_in.len() - cursor >= FRAME_HEADER_LEN {
            let kind = self.mux_in[cursor];
            let stream_id = u32::from_be_bytes([
                self.mux_in[cursor + 1],
                self.mux_in[cursor + 2],
                self.mux_in[cursor + 3],
                self.mux_in[cursor + 4],
            ]);
            let len = u32::from_be_bytes([
                self.mux_in[cursor + 5],
                self.mux_in[cursor + 6],
                self.mux_in[cursor + 7],
                self.mux_in[cursor + 8],
            ]) as usize;
            if len > MAX_FRAME_LEN {
                return Err(io::Error::new(
                    ErrorKind::InvalidData,
                    "trame BRMX supérieure à la borne maximale",
                ));
            }
            if self.mux_in.len() - cursor < FRAME_HEADER_LEN + len {
                break;
            }
            let payload_start = cursor + FRAME_HEADER_LEN;
            let payload_end = payload_start + len;
            let payload = self.mux_in[payload_start..payload_end].to_vec();
            cursor = payload_end;
            self.handle_frame(kind, stream_id, &payload)?;
            // Toute trame BRMX valide reçue met à jour l'activité RX du pair ;
            // seul FRAME_PONG réinitialise `last_pong_received` (plafond dur bidirectionnel).
            self.last_peer_rx = Instant::now();
        }

        if cursor > 0 {
            self.mux_in.drain(..cursor);
        }
        if opening {
            self.expire_connecting(Instant::now());
            // Sur macOS POLLHUP signale aussi une simple fin d'écriture.
            // Un envoi vide teste le sens retour sans lire ni écrire de données.
            self.connecting
                .retain_mut(|(_, client)| match client.write(&[]) {
                    Ok(_) => true,
                    Err(e) => matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted),
                });
            self.note_connecting("ready");
            while let Some((_, stream)) = self.connecting.pop_front() {
                self.open_local(stream);
            }
        }
        Ok(())
    }

    fn handle_frame(&mut self, kind: u8, stream_id: u32, payload: &[u8]) -> io::Result<()> {
        match kind {
            FRAME_OPEN => {
                if !payload.is_empty() {
                    return Err(io::Error::new(
                        ErrorKind::InvalidData,
                        "trame OPEN avec charge non vide",
                    ));
                }
                let target_socket = match &self.role {
                    RelayRole::Server { target_socket } => *target_socket,
                    RelayRole::Client { .. } => {
                        return Err(io::Error::new(
                            ErrorKind::InvalidData,
                            "trame OPEN inattendue côté client",
                        ));
                    }
                };
                if self.streams.len() >= MAX_CONCURRENT_STREAMS
                    || self.streams.contains_key(&stream_id)
                {
                    self.enqueue_frame(FRAME_CLOSE, stream_id, &[]);
                    return Ok(());
                }
                match connect_unix_local(target_socket) {
                    Ok(stream) => {
                        self.streams.insert(stream_id, StreamState::new(stream));
                    }
                    Err(_) => {
                        self.enqueue_frame(FRAME_CLOSE, stream_id, &[]);
                    }
                }
            }
            FRAME_DATA => {
                let mut action_close = false;
                let mut action_window = 0u32;
                let mut remove_clean = false;
                if let Some(st) = self.streams.get_mut(&stream_id) {
                    if st.peer_eof
                        || st.to_socket.len().saturating_add(payload.len())
                            > (INITIAL_WINDOW as usize) + MAX_CHUNK
                    {
                        action_close = true;
                    } else {
                        st.to_socket.extend(payload);
                        match drain_stream_writes(st) {
                            Ok(delta) => {
                                action_window = delta;
                                remove_clean = st.is_fully_closed();
                            }
                            Err(_) => action_close = true,
                        }
                    }
                }
                if action_close {
                    self.streams.remove(&stream_id);
                    self.enqueue_frame(FRAME_CLOSE, stream_id, &[]);
                } else {
                    if action_window > 0 {
                        self.enqueue_window(stream_id, action_window);
                    }
                    if remove_clean {
                        self.streams.remove(&stream_id);
                    }
                }
            }
            FRAME_WINDOW => {
                if payload.len() != 4 {
                    return Err(io::Error::new(
                        ErrorKind::InvalidData,
                        "trame WINDOW invalide",
                    ));
                }
                let delta = u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]);
                if let Some(st) = self.streams.get_mut(&stream_id) {
                    st.send_window = st.send_window.saturating_add(delta);
                }
            }
            FRAME_EOF => {
                if !payload.is_empty() {
                    return Err(io::Error::new(
                        ErrorKind::InvalidData,
                        "trame EOF avec charge non vide",
                    ));
                }
                let mut remove_clean = false;
                if let Some(st) = self.streams.get_mut(&stream_id) {
                    st.peer_eof = true;
                    if st.to_socket.is_empty() && !st.local_write_shutdown {
                        let _ = st.stream.shutdown(Shutdown::Write);
                        st.local_write_shutdown = true;
                        remove_clean = st.is_fully_closed();
                    }
                }
                if remove_clean {
                    self.streams.remove(&stream_id);
                }
            }
            FRAME_CLOSE => {
                self.streams.remove(&stream_id);
            }
            FRAME_PING => {
                if payload.len() != 4 {
                    return Err(io::Error::new(
                        ErrorKind::InvalidData,
                        "trame PING invalide",
                    ));
                }
                self.enqueue_frame(FRAME_PONG, 0, payload);
            }
            FRAME_PONG => {
                if payload.len() != 4 {
                    return Err(io::Error::new(
                        ErrorKind::InvalidData,
                        "trame PONG invalide",
                    ));
                }
                self.last_pong_received = Instant::now();
            }
            _ => {
                return Err(io::Error::new(
                    ErrorKind::InvalidData,
                    format!("type de trame BRMX inconnu : {kind}"),
                ));
            }
        }
        Ok(())
    }

    fn expire_connecting(&mut self, now: Instant) {
        while self
            .connecting
            .front()
            .is_some_and(|(until, _)| *until <= now)
        {
            self.connecting.pop_front();
            self.expired += 1;
        }
    }

    fn note_connecting(&self, outcome: &str) {
        if self.connecting.is_empty() && self.refused == 0 && self.expired == 0 {
            return;
        }
        let at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        eprintln!(
            "bridget_relay_handshake observed_at={at} outcome={outcome} elapsed_ms={} waiting={} expired={} refused={}",
            self.started_at.elapsed().as_millis(),
            self.connecting.len(),
            self.expired,
            self.refused
        );
    }

    fn open_local(&mut self, stream: UnixStream) {
        let RelayRole::Client { next_stream_id, .. } = &mut self.role else {
            return;
        };
        let mut id = *next_stream_id;
        loop {
            id = id.wrapping_add(1).max(1);
            if !self.streams.contains_key(&id) {
                break;
            }
        }
        *next_stream_id = id;
        self.streams.insert(id, StreamState::new(stream));
        self.enqueue_frame(FRAME_OPEN, id, &[]);
    }

    // Le délai avant la prochaine tentative de transport reste intégral.
    // Le relais accepte les connexions locales sans traiter leurs requêtes.
    fn wait_for_transport(&mut self, delay: Duration, shutdown: &AtomicBool) -> io::Result<()> {
        let RelayRole::Client { listener, .. } = self.role else {
            return Ok(());
        };
        let until = Instant::now() + delay;
        while !shutdown.load(Ordering::Relaxed) {
            let now = Instant::now();
            self.expire_connecting(now);
            if now >= until {
                break;
            }
            let mut fd = libc::pollfd {
                fd: if now < self.accept_after {
                    -1
                } else {
                    listener.as_raw_fd()
                },
                events: libc::POLLIN,
                revents: 0,
            };
            let ms = (until - now).as_millis().clamp(1, 100) as i32;
            // SAFETY: un seul descripteur du listener vivant ou -1, ignoré par poll.
            let rc = unsafe { libc::poll(&mut fd, 1, ms) };
            if rc < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == ErrorKind::Interrupted {
                    continue;
                }
                return Err(err);
            }
            if fd.revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL) != 0 {
                return Err(io::Error::other("écoute locale interrompue"));
            }
            if fd.revents & libc::POLLIN != 0 {
                self.accept_local_clients();
            }
        }
        Ok(())
    }

    fn accept_local_clients(&mut self) {
        let RelayRole::Client { listener, .. } = self.role else {
            return;
        };
        // Une rafale ne doit pas retarder la lecture de la bannière. Avant
        // celle-ci, aucun descripteur en attente n'entre dans le poll métier.
        for _ in 0..MAX_CONNECTING {
            if self.streams.len() >= MAX_CONCURRENT_STREAMS {
                break;
            }
            let (stream, _) = match listener.accept() {
                Ok(pair) => pair,
                Err(err) if err.kind() == ErrorKind::WouldBlock => break,
                Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                Err(err) => {
                    // Une pénurie de descripteurs laisse le listener lisible.
                    // Continuer à servir les connexions déjà admises.
                    self.accept_after = Instant::now() + Duration::from_millis(100);
                    eprintln!("bridget_relay_accept error={:?}", err.kind());
                    break;
                }
            };
            if set_cloexec(stream.as_raw_fd()).is_err() || stream.set_nonblocking(true).is_err() {
                continue;
            }
            if self.handshake_received {
                self.open_local(stream);
            } else if self.connecting.len() < MAX_CONNECTING {
                self.connecting
                    .push_back((Instant::now() + CONNECTING_TIMEOUT, stream));
            } else {
                self.refused += 1;
            }
        }
    }

    fn service_stream_events(&mut self, ready: &[(u32, i16)]) {
        let mut to_close = Vec::new();
        let mut to_remove = Vec::new();
        let mut frames_data: Vec<(u32, Vec<u8>)> = Vec::new();
        let mut frames_eof: Vec<u32> = Vec::new();
        let mut frames_window: Vec<(u32, u32)> = Vec::new();
        let mut mux_out_budget = MUX_OUT_HIGH_WATER.saturating_sub(self.mux_out_pending_len());

        for &(stream_id, revents) in ready {
            let Some(st) = self.streams.get_mut(&stream_id) else {
                continue;
            };
            if (revents & (libc::POLLERR | libc::POLLNVAL)) != 0 {
                to_close.push(stream_id);
                continue;
            }
            // macOS signale un client parti par POLLHUP seul, sans POLLOUT. Tenter
            // l'écriture dans ce cas aussi : son échec libère le flux des deux
            // côtés, au lieu de garder la réponse non lue et l'émetteur bloqué.
            if (revents & (libc::POLLOUT | libc::POLLHUP)) != 0 {
                match drain_stream_writes(st) {
                    Ok(delta) => {
                        if delta > 0 {
                            frames_window.push((stream_id, delta));
                        }
                    }
                    Err(_) => {
                        to_close.push(stream_id);
                        continue;
                    }
                }
            }
            if !st.local_eof_sent
                && st.send_window > 0
                && mux_out_budget > 0
                && (revents & (libc::POLLIN | libc::POLLHUP)) != 0
            {
                let max_read = (st.send_window as usize).min(MAX_CHUNK).min(mux_out_budget);
                let mut buf = vec![0u8; max_read];
                match st.stream.read(&mut buf) {
                    Ok(0) => {
                        st.local_eof_sent = true;
                        frames_eof.push(stream_id);
                    }
                    Ok(n) => {
                        buf.truncate(n);
                        st.send_window = st.send_window.saturating_sub(n as u32);
                        mux_out_budget = mux_out_budget.saturating_sub(n);
                        frames_data.push((stream_id, buf));
                    }
                    Err(err) if err.kind() == ErrorKind::WouldBlock => {}
                    Err(_) => {
                        to_close.push(stream_id);
                        continue;
                    }
                }
            }
            if st.is_fully_closed() {
                to_remove.push(stream_id);
            }
        }

        for (id, delta) in frames_window {
            self.enqueue_window(id, delta);
        }
        for (id, data) in frames_data {
            self.enqueue_frame(FRAME_DATA, id, &data);
        }
        for id in frames_eof {
            self.enqueue_frame(FRAME_EOF, id, &[]);
        }
        for id in to_close {
            self.streams.remove(&id);
            self.enqueue_frame(FRAME_CLOSE, id, &[]);
        }
        for id in to_remove {
            self.streams.remove(&id);
        }
    }

    fn run(mut self, shutdown: &AtomicBool) -> io::Result<()> {
        let result = self.run_tunnel(shutdown);
        if !self.handshake_received {
            self.note_connecting("closed");
        }
        result
    }

    fn run_tunnel(&mut self, shutdown: &AtomicBool) -> io::Result<()> {
        set_nonblocking(self.mux_rx_fd)?;
        set_nonblocking(self.mux_tx_fd)?;
        self.flush_mux_out()?;

        while !shutdown.load(Ordering::Relaxed) {
            let now = Instant::now();
            self.expire_connecting(now);
            if !self.handshake_received && now.duration_since(self.started_at) > HANDSHAKE_TIMEOUT {
                return Err(io::Error::new(
                    ErrorKind::TimedOut,
                    "délai dépassé sur la bannière BRMX0001",
                ));
            }
            if let RelayRole::Client {
                ping_interval,
                pong_timeout,
                ..
            } = self.role
                && self.handshake_received
            {
                let rx_expired = now.duration_since(self.last_peer_rx) > pong_timeout;
                let pong_expired = now.duration_since(self.last_pong_received) > pong_timeout;
                let hard_pong_expired =
                    now.duration_since(self.last_pong_received) > pong_timeout.saturating_mul(3);
                if (rx_expired && pong_expired) || hard_pong_expired {
                    return Err(io::Error::new(
                        ErrorKind::TimedOut,
                        "délai dépassé sur le battement PONG du tunnel SSH",
                    ));
                }
                if now.duration_since(self.last_ping_sent) >= ping_interval {
                    self.ping_seq = self.ping_seq.wrapping_add(1);
                    self.last_ping_sent = now;
                    self.enqueue_frame(FRAME_PING, 0, &self.ping_seq.to_be_bytes());
                    self.flush_mux_out()?;
                }
            }
            self.check_mux_out_bounds()?;

            let mut pollfds: Vec<libc::pollfd> = Vec::with_capacity(self.streams.len() + 3);
            pollfds.push(libc::pollfd {
                fd: self.mux_rx_fd,
                events: libc::POLLIN,
                revents: 0,
            });
            let tx_idx = if self.has_mux_out() {
                let idx = pollfds.len();
                pollfds.push(libc::pollfd {
                    fd: self.mux_tx_fd,
                    events: libc::POLLOUT,
                    revents: 0,
                });
                Some(idx)
            } else {
                None
            };
            let listener_idx = match &self.role {
                RelayRole::Client { listener, .. }
                    if now >= self.accept_after && self.streams.len() < MAX_CONCURRENT_STREAMS =>
                {
                    let idx = pollfds.len();
                    pollfds.push(libc::pollfd {
                        fd: listener.as_raw_fd(),
                        events: libc::POLLIN,
                        revents: 0,
                    });
                    Some(idx)
                }
                _ => None,
            };

            let allow_stream_reads = self.mux_out_pending_len() < MUX_OUT_HIGH_WATER;
            let mut stream_entries: Vec<(u32, usize)> = Vec::with_capacity(self.streams.len());
            for (&stream_id, st) in &self.streams {
                let mut events: i16 = 0;
                if !st.local_eof_sent && st.send_window > 0 && allow_stream_reads {
                    events |= libc::POLLIN;
                }
                if !st.to_socket.is_empty() {
                    events |= libc::POLLOUT;
                }
                // POLLHUP est rendu même sans événement demandé : un flux qui
                // attend seulement l'autre machine ferait tourner la boucle à
                // vide. La trame WINDOW, EOF, DATA ou CLOSE attendue le reprend.
                if events == 0 {
                    continue;
                }
                let idx = pollfds.len();
                pollfds.push(libc::pollfd {
                    fd: st.stream.as_raw_fd(),
                    events,
                    revents: 0,
                });
                stream_entries.push((stream_id, idx));
            }

            // SAFETY: `pollfds` pointe vers un tableau contigu valide de `pollfds.len()` entrées.
            let rc = unsafe {
                libc::poll(
                    pollfds.as_mut_ptr(),
                    pollfds.len() as libc::nfds_t,
                    POLL_SLICE_MS,
                )
            };
            #[cfg(test)]
            POLL_ROUNDS.fetch_add(1, Ordering::Relaxed);
            if rc < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == ErrorKind::Interrupted {
                    continue;
                }
                return Err(err);
            }
            if rc == 0 {
                continue;
            }

            if (pollfds[0].revents & (libc::POLLERR | libc::POLLNVAL)) != 0 {
                return Err(io::Error::new(
                    ErrorKind::BrokenPipe,
                    "erreur sur la lecture du canal mux",
                ));
            }
            if (pollfds[0].revents & (libc::POLLIN | libc::POLLHUP)) != 0 && !self.read_mux_in()? {
                return Ok(());
            }

            if let Some(idx) = tx_idx {
                if (pollfds[idx].revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL)) != 0 {
                    return Err(io::Error::new(
                        ErrorKind::BrokenPipe,
                        "canal mux fermé en écriture",
                    ));
                }
                if (pollfds[idx].revents & libc::POLLOUT) != 0 {
                    self.flush_mux_out()?;
                }
            }

            if let Some(idx) = listener_idx
                && (pollfds[idx].revents & libc::POLLIN) != 0
            {
                self.accept_local_clients();
            }

            let mut ready = Vec::new();
            for (stream_id, idx) in stream_entries {
                let rev = pollfds[idx].revents;
                if rev != 0 {
                    ready.push((stream_id, rev));
                }
            }
            if !ready.is_empty() {
                self.service_stream_events(&ready);
            }

            // Vidange opportuniste immédiate pour minimiser la latence aller-retour.
            self.flush_mux_out()?;
        }
        Ok(())
    }
}

fn drain_stream_writes(st: &mut StreamState) -> io::Result<u32> {
    while !st.to_socket.is_empty() {
        let (front, _) = st.to_socket.as_slices();
        if front.is_empty() {
            st.to_socket.make_contiguous();
            continue;
        }
        match st.stream.write(front) {
            Ok(0) => {
                return Err(io::Error::new(
                    ErrorKind::WriteZero,
                    "socket locale fermée en écriture",
                ));
            }
            Ok(n) => {
                st.to_socket.drain(..n);
                st.unacked_consumed = st.unacked_consumed.saturating_add(n as u32);
            }
            Err(err) if err.kind() == ErrorKind::WouldBlock => break,
            Err(err) => return Err(err),
        }
    }
    if st.to_socket.is_empty() && st.peer_eof && !st.local_write_shutdown {
        let _ = st.stream.shutdown(Shutdown::Write);
        st.local_write_shutdown = true;
    }
    if st.unacked_consumed >= WINDOW_ACK_THRESHOLD {
        let delta = st.unacked_consumed;
        st.unacked_consumed = 0;
        Ok(delta)
    } else {
        Ok(0)
    }
}

fn terminate_child(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

pub fn run_server(args: &[String]) {
    if args.iter().any(|arg| arg == "--probe") {
        println!("brmx-v1");
        return;
    }
    let mut socket_path: Option<PathBuf> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--socket" => {
                if let Some(val) = args.get(i + 1) {
                    socket_path = Some(PathBuf::from(val));
                    i += 2;
                } else {
                    eprintln!("bridget federation relay-server : --socket exige un chemin");
                    crate::cli_table::exit(2);
                }
            }
            other => {
                eprintln!("bridget federation relay-server : option inconnue {other}");
                crate::cli_table::exit(2);
            }
        }
    }
    let Some(socket_path) = socket_path else {
        eprintln!("Usage : bridget federation relay-server --socket <CHEMIN> | --probe");
        crate::cli_table::exit(2);
    };

    install_signal_handlers();
    let engine = MuxEngine::new(
        RelayRole::Server {
            target_socket: &socket_path,
        },
        libc::STDIN_FILENO,
        libc::STDOUT_FILENO,
    );
    if let Err(err) = engine.run(&SHUTDOWN_REQUESTED) {
        eprintln!("bridget federation relay-server : {err}");
        crate::cli_table::exit(1);
    }
}

pub fn run_client(args: &[String]) {
    if args.iter().any(|arg| arg == "--probe") {
        println!("brmx-v1");
        return;
    }
    let mut socket_path: Option<PathBuf> = None;
    let mut cmd_index: Option<usize> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--socket" => {
                if let Some(val) = args.get(i + 1) {
                    socket_path = Some(PathBuf::from(val));
                    i += 2;
                } else {
                    eprintln!("bridget federation relay-client : --socket exige un chemin");
                    crate::cli_table::exit(2);
                }
            }
            "--" => {
                cmd_index = Some(i + 1);
                break;
            }
            other => {
                eprintln!("bridget federation relay-client : option inconnue {other}");
                crate::cli_table::exit(2);
            }
        }
    }
    let (Some(socket_path), Some(cmd_start)) = (socket_path, cmd_index) else {
        eprintln!(
            "Usage : bridget federation relay-client --socket <CHEMIN> -- <COMMANDE> [ARGS...] | --probe"
        );
        crate::cli_table::exit(2);
    };
    let transport_cmd = &args[cmd_start..];
    if transport_cmd.is_empty() {
        eprintln!("bridget federation relay-client : commande de transport requise après --");
        crate::cli_table::exit(2);
    }

    install_signal_handlers();
    let (listener, bound_dev_ino) = match bind_private_unix_listener(&socket_path) {
        Ok(bound) => bound,
        Err(err) => {
            eprintln!(
                "bridget federation relay-client : impossible d'écouter sur {} ({err})",
                socket_path.display()
            );
            crate::cli_table::exit(1);
        }
    };

    let mut backoff_ms = 500u64;
    let mut delay = Duration::ZERO;
    while !SHUTDOWN_REQUESTED.load(Ordering::Relaxed) {
        // Une tentative, une file. Aucun descripteur de la tentative précédente.
        let mut engine = MuxEngine::new(
            RelayRole::Client {
                listener: &listener,
                next_stream_id: 1,
                ping_interval: PING_INTERVAL,
                pong_timeout: PONG_TIMEOUT,
            },
            -1,
            -1,
        );
        if let Err(err) = engine.wait_for_transport(delay, &SHUTDOWN_REQUESTED) {
            eprintln!("bridget federation relay-client : {err}");
            break;
        }
        if SHUTDOWN_REQUESTED.load(Ordering::Relaxed) {
            break;
        }
        let started = Instant::now();
        let mut child = match Command::new(&transport_cmd[0])
            .args(&transport_cmd[1..])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
        {
            Ok(child) => child,
            Err(err) => {
                eprintln!(
                    "bridget federation relay-client : échec lancement transport ({err}), nouvelle tentative dans {backoff_ms} ms"
                );
                engine.note_connecting("spawn_failed");
                delay = Duration::from_millis(backoff_ms);
                backoff_ms = (backoff_ms * 2).min(5000);
                continue;
            }
        };

        let child_stdin = child.stdin.take().expect("stdin pipé");
        let child_stdout = child.stdout.take().expect("stdout pipé");
        engine.mux_rx_fd = child_stdout.as_raw_fd();
        engine.mux_tx_fd = child_stdin.as_raw_fd();
        engine.started_at = Instant::now();
        let outcome = engine.run(&SHUTDOWN_REQUESTED);
        drop(child_stdin);
        drop(child_stdout);
        terminate_child(&mut child);

        if SHUTDOWN_REQUESTED.load(Ordering::Relaxed) {
            break;
        }
        if started.elapsed() >= Duration::from_secs(10) {
            backoff_ms = 500;
        }
        match outcome {
            Ok(()) => eprintln!(
                "bridget federation relay-client : tunnel fermé, reconnexion dans {backoff_ms} ms"
            ),
            Err(err) => eprintln!(
                "bridget federation relay-client : tunnel interrompu ({err}), reconnexion dans {backoff_ms} ms"
            ),
        }
        delay = Duration::from_millis(backoff_ms);
        backoff_ms = (backoff_ms * 2).min(5000);
    }

    drop(listener);
    cleanup_bound_socket(&socket_path, bound_dev_ino);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::thread;

    fn temp_dir(name: &str) -> PathBuf {
        let short_id = &uuid::Uuid::new_v4().simple().to_string()[..8];
        let dir = PathBuf::from("/tmp").join(format!("brx-{name}-{short_id}"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        dir
    }

    struct MuxHarness {
        client_sock: PathBuf,
        shutdown: Arc<AtomicBool>,
        client_thread: Option<thread::JoinHandle<io::Result<()>>>,
        server_thread: Option<thread::JoinHandle<io::Result<()>>>,
        _dir: PathBuf,
    }

    impl MuxHarness {
        fn start(
            dir: PathBuf,
            backend_sock: PathBuf,
            ping_interval: Duration,
            pong_timeout: Duration,
        ) -> Self {
            let client_sock = dir.join("client.sock");
            let (listener, _) = bind_private_unix_listener(&client_sock).unwrap();
            let (client_end, server_end) = UnixStream::pair().unwrap();
            let shutdown = Arc::new(AtomicBool::new(false));

            let s_shut = Arc::clone(&shutdown);
            let s_target = backend_sock.clone();
            let server_thread = thread::spawn(move || {
                let engine = MuxEngine::new(
                    RelayRole::Server {
                        target_socket: &s_target,
                    },
                    server_end.as_raw_fd(),
                    server_end.as_raw_fd(),
                );
                let res = engine.run(&s_shut);
                drop(server_end);
                res
            });

            let c_shut = Arc::clone(&shutdown);
            let client_thread = thread::spawn(move || {
                let engine = MuxEngine::new(
                    RelayRole::Client {
                        listener: &listener,
                        next_stream_id: 1,
                        ping_interval,
                        pong_timeout,
                    },
                    client_end.as_raw_fd(),
                    client_end.as_raw_fd(),
                );
                let res = engine.run(&c_shut);
                drop(client_end);
                drop(listener);
                res
            });

            Self {
                client_sock,
                shutdown,
                client_thread: Some(client_thread),
                server_thread: Some(server_thread),
                _dir: dir,
            }
        }
    }

    impl Drop for MuxHarness {
        fn drop(&mut self) {
            self.shutdown.store(true, Ordering::SeqCst);
            if let Some(h) = self.client_thread.take() {
                let _ = h.join();
            }
            if let Some(h) = self.server_thread.take() {
                let _ = h.join();
            }
            let _ = std::fs::remove_dir_all(&self._dir);
        }
    }

    fn spawn_echo_backend(sock_path: &Path, stop: Arc<AtomicBool>) -> thread::JoinHandle<()> {
        let listener = UnixListener::bind(sock_path).unwrap();
        listener.set_nonblocking(true).unwrap();
        thread::spawn(move || {
            let mut workers = Vec::new();
            while !stop.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut conn, _)) => {
                        // Sur macOS/BSD, accept() hérite de O_NONBLOCK du listener.
                        conn.set_nonblocking(false).unwrap();
                        workers.push(thread::spawn(move || {
                            let mut buf = [0u8; 8192];
                            while let Ok(n) = conn.read(&mut buf) {
                                if n == 0 {
                                    break;
                                }
                                if conn.write_all(&buf[..n]).is_err() {
                                    break;
                                }
                            }
                            let _ = conn.shutdown(Shutdown::Write);
                        }));
                    }
                    Err(err) if err.kind() == ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
            for w in workers {
                let _ = w.join();
            }
        })
    }

    #[test]
    fn relay_multiplexes_64_concurrent_streams_and_large_window_updates() {
        let dir = temp_dir("concurrent64");
        let backend_sock = dir.join("backend.sock");
        let backend_stop = Arc::new(AtomicBool::new(false));
        let backend = spawn_echo_backend(&backend_sock, Arc::clone(&backend_stop));

        let harness = MuxHarness::start(
            dir.clone(),
            backend_sock,
            Duration::from_secs(5),
            Duration::from_secs(15),
        );
        // Vérifier le mode 0600 de la socket créée.
        let mode = std::fs::symlink_metadata(&harness.client_sock)
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);

        let mut handles = Vec::new();
        for idx in 0..64usize {
            let sock = harness.client_sock.clone();
            handles.push(thread::spawn(move || {
                let mut stream = UnixStream::connect(&sock).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                // 320 Kio dépasse INITIAL_WINDOW (256 Kio) et exerce les trames WINDOW.
                let payload = if idx == 0 {
                    vec![b'A' + (idx % 26) as u8; 320 * 1024]
                } else {
                    format!("hello-stream-{idx}\n").into_bytes()
                };
                let expected = payload.clone();
                let mut writer = stream.try_clone().unwrap();
                let w = thread::spawn(move || {
                    writer.write_all(&payload).unwrap();
                    writer.shutdown(Shutdown::Write).unwrap();
                });
                let mut received = Vec::new();
                stream.read_to_end(&mut received).unwrap();
                w.join().unwrap();
                assert_eq!(received.len(), expected.len());
                assert_eq!(received, expected);
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        backend_stop.store(true, Ordering::SeqCst);
        backend.join().unwrap();
    }

    #[test]
    fn relay_slow_reader_does_not_head_of_line_block_fast_streams() {
        let dir = temp_dir("no-hol");
        let backend_sock = dir.join("backend.sock");
        let listener = UnixListener::bind(&backend_sock).unwrap();
        let backend = thread::spawn(move || {
            // Premier flux : pousse 512 Kio immédiatement (le client ne lira rien).
            let (mut slow_conn, _) = listener.accept().unwrap();
            let slow_writer = thread::spawn(move || {
                let chunk = vec![b'Z'; 16 * 1024];
                for _ in 0..32 {
                    if slow_conn.write_all(&chunk).is_err() {
                        break;
                    }
                }
            });
            // Second flux : echo rapide.
            let (mut fast_conn, _) = listener.accept().unwrap();
            let mut buf = [0u8; 64];
            let n = fast_conn.read(&mut buf).unwrap();
            fast_conn.write_all(&buf[..n]).unwrap();
            let _ = fast_conn.shutdown(Shutdown::Write);
            let _ = slow_writer.join();
        });

        let harness = MuxHarness::start(
            dir.clone(),
            backend_sock,
            Duration::from_secs(5),
            Duration::from_secs(15),
        );

        // Ouvre le flux lent sans rien lire.
        let _slow_client = UnixStream::connect(&harness.client_sock).unwrap();
        thread::sleep(Duration::from_millis(80));

        // Le flux rapide doit répondre en moins de 1 s malgré la fenêtre pleine du flux lent.
        let mut fast_client = UnixStream::connect(&harness.client_sock).unwrap();
        fast_client
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let started = Instant::now();
        fast_client.write_all(b"ping-fast\n").unwrap();
        let mut reply = [0u8; 32];
        let n = fast_client.read(&mut reply).unwrap();
        assert_eq!(&reply[..n], b"ping-fast\n");
        assert!(started.elapsed() < Duration::from_secs(1));

        drop(_slow_client);
        drop(harness);
        backend.join().unwrap();
    }

    /// Incident du 24/12/2026 : un client part sans lire une grosse réponse. Le
    /// flux restait ouvert des deux côtés et l'émetteur distant bloqué.
    #[test]
    fn relay_frees_the_remote_writer_when_the_client_leaves_without_reading() {
        let dir = temp_dir("abandon");
        let backend_sock = dir.join("backend.sock");
        let listener = UnixListener::bind(&backend_sock).unwrap();
        let (released, wait_released) = std::sync::mpsc::channel();
        let backend = thread::spawn(move || {
            let (mut conn, _) = listener.accept().unwrap();
            let failed = conn.write_all(&vec![b'Z'; 4 * 1024 * 1024]).is_err();
            let _ = released.send(failed);
        });
        let harness = MuxHarness::start(
            dir.clone(),
            backend_sock,
            Duration::from_secs(5),
            Duration::from_secs(15),
        );
        let client = UnixStream::connect(&harness.client_sock).unwrap();
        // Laisser la fenêtre se remplir avant le départ du client.
        thread::sleep(Duration::from_millis(300));
        drop(client);
        let failed = wait_released.recv_timeout(Duration::from_secs(5));
        drop(harness);
        backend.join().unwrap();
        assert_eq!(failed, Ok(true), "l'émetteur distant doit être libéré");
    }

    /// Émetteur parti, fenêtre épuisée, lecteur en pause : la boucle attend sans
    /// occuper le processeur, puis remet la fin quand le lecteur reprend.
    #[test]
    fn relay_waits_without_spinning_then_delivers_the_tail() {
        let dir = temp_dir("tail");
        let backend_sock = dir.join("backend.sock");
        let listener = UnixListener::bind(&backend_sock).unwrap();
        let total = INITIAL_WINDOW as usize + 64 * 1024;
        let backend = thread::spawn(move || {
            let (mut conn, _) = listener.accept().unwrap();
            conn.write_all(&vec![b'Q'; total]).unwrap();
        });
        let harness = MuxHarness::start(
            dir.clone(),
            backend_sock,
            Duration::from_secs(5),
            Duration::from_secs(15),
        );
        let mut client = UnixStream::connect(&harness.client_sock).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        thread::sleep(Duration::from_millis(300));
        let before = POLL_ROUNDS.load(Ordering::Relaxed);
        thread::sleep(Duration::from_millis(500));
        let rounds = POLL_ROUNDS.load(Ordering::Relaxed) - before;
        let mut received = Vec::new();
        client.read_to_end(&mut received).unwrap();
        assert_eq!(received.len(), total);
        assert!(rounds < 20_000, "la boucle tourne à vide : {rounds} tours");
        drop(client);
        drop(harness);
        backend.join().unwrap();
    }

    #[test]
    fn relay_closes_stream_cleanly_when_remote_socket_missing() {
        let dir = temp_dir("missing-remote");
        let missing = dir.join("absent.sock");
        let harness = MuxHarness::start(
            dir.clone(),
            missing,
            Duration::from_secs(5),
            Duration::from_secs(15),
        );

        let mut client = UnixStream::connect(&harness.client_sock).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let _ = client.write_all(b"hello\n");
        let mut buf = [0u8; 16];
        let res = client.read(&mut buf);
        assert!(matches!(res, Ok(0)) || res.is_err());
    }

    #[test]
    fn inc22f09c47_no_open_before_banner_and_no_replay_after_failure() {
        let dir = temp_dir("banner");
        let sock = dir.join("client.sock");
        let (listener, _) = bind_private_unix_listener(&sock).unwrap();
        let new_engine = || {
            MuxEngine::new(
                RelayRole::Client {
                    listener: &listener,
                    next_stream_id: 1,
                    ping_interval: PING_INTERVAL,
                    pong_timeout: PONG_TIMEOUT,
                },
                -1,
                -1,
            )
        };
        let mut engine = new_engine();
        let mut old = UnixStream::connect(&sock).unwrap();
        old.write_all(b"old").unwrap();
        engine.accept_local_clients();
        assert_eq!(engine.mux_out.len(), BANNER.len());
        assert!(engine.streams.is_empty());
        old.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
        drop(engine);
        let mut byte = [0];
        let result = old.read(&mut byte);
        assert!(
            matches!(result, Ok(0))
                || result.is_err_and(|e| e.kind() == ErrorKind::ConnectionReset)
        );
        let mut current = new_engine();
        let gone = UnixStream::connect(&sock).unwrap();
        current.accept_local_clients();
        drop(gone);
        let mut fresh = UnixStream::connect(&sock).unwrap();
        fresh.write_all(b"request").unwrap();
        fresh.shutdown(Shutdown::Write).unwrap();
        current.accept_local_clients();
        current.mux_in.extend_from_slice(&BANNER[..4]);
        current.process_mux_frames().unwrap();
        assert_eq!(current.mux_out.len(), BANNER.len());
        current.mux_in.extend_from_slice(&BANNER[4..]);
        current.process_mux_frames().unwrap();
        assert_eq!(
            current.mux_out_pending_len(),
            BANNER.len() + FRAME_HEADER_LEN
        );
        assert_eq!(current.mux_out_ctrl.front().unwrap()[0], FRAME_OPEN);
        assert_eq!(current.streams.len(), 1);
        let mut request = [0; 7];
        let peer = &mut current.streams.values_mut().next().unwrap().stream;
        peer.read_exact(&mut request).unwrap();
        assert_eq!(request, *b"request");
        peer.write_all(b"r").unwrap();
        fresh.read_exact(&mut byte).unwrap();
        assert_eq!(byte, *b"r");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn inc22f09c47_reconnect_delay_accepts_but_never_dispatches_or_shortens_backoff() {
        let dir = temp_dir("pause");
        let sock = dir.join("client.sock");
        let (listener, _) = bind_private_unix_listener(&sock).unwrap();
        let mut engine = MuxEngine::new(
            RelayRole::Client {
                listener: &listener,
                next_stream_id: 1,
                ping_interval: PING_INTERVAL,
                pong_timeout: PONG_TIMEOUT,
            },
            -1,
            -1,
        );
        let mut client = UnixStream::connect(&sock).unwrap();
        client.write_all(b"test").unwrap();
        let start = Instant::now();
        let delay = Duration::from_millis(40);
        engine
            .wait_for_transport(delay, &AtomicBool::new(false))
            .unwrap();
        assert!(start.elapsed() >= delay);
        assert!(engine.streams.is_empty());
        assert_eq!(engine.connecting.len(), 1);
        assert_eq!(engine.mux_out.len(), BANNER.len());
        engine.mux_in.extend_from_slice(BANNER);
        engine.process_mux_frames().unwrap();
        assert_eq!(engine.streams.len(), 1);
        let mut data = [0; 4];
        engine
            .streams
            .values_mut()
            .next()
            .unwrap()
            .stream
            .read_exact(&mut data)
            .unwrap();
        assert_eq!(&data, b"test");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn inc22f09c47_saturation_is_bounded_and_expired_connections_never_open() {
        let dir = temp_dir("burst");
        let sock = dir.join("client.sock");
        let (listener, _) = bind_private_unix_listener(&sock).unwrap();
        let mut engine = MuxEngine::new(
            RelayRole::Client {
                listener: &listener,
                next_stream_id: 1,
                ping_interval: PING_INTERVAL,
                pong_timeout: PONG_TIMEOUT,
            },
            -1,
            -1,
        );
        for _ in 0..MAX_CONNECTING + 3 {
            let _local = UnixStream::connect(&sock).unwrap();
            engine.accept_local_clients();
        }
        assert_eq!(engine.connecting.len(), MAX_CONNECTING);
        assert_eq!(engine.refused, 3);
        engine.expire_connecting(Instant::now() + CONNECTING_TIMEOUT);
        assert_eq!(engine.expired, MAX_CONNECTING);
        engine.mux_in.extend_from_slice(BANNER);
        engine.process_mux_frames().unwrap();
        assert_eq!(engine.mux_out.len(), BANNER.len());
        assert!(engine.streams.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn relay_watchdog_detects_silent_dead_tunnel() {
        let dir = temp_dir("watchdog");
        let client_sock = dir.join("client.sock");
        let (listener, _) = bind_private_unix_listener(&client_sock).unwrap();
        let (client_end, mut blackhole_end) = UnixStream::pair().unwrap();
        // Le serveur envoie seulement la bannière puis ne répond jamais aux PING.
        blackhole_end.write_all(BANNER).unwrap();
        let shutdown = Arc::new(AtomicBool::new(false));
        let started = Instant::now();
        let engine = MuxEngine::new(
            RelayRole::Client {
                listener: &listener,
                next_stream_id: 1,
                ping_interval: Duration::from_millis(50),
                pong_timeout: Duration::from_millis(200),
            },
            client_end.as_raw_fd(),
            client_end.as_raw_fd(),
        );
        let err = engine.run(&shutdown).unwrap_err();
        assert_eq!(err.kind(), ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(2));
        drop(blackhole_end);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ctrl_frames_preempt_queued_bulk_data_while_preserving_stream_eof_order() {
        let dir = temp_dir("ctrl-prio");
        let sock = dir.join("client.sock");
        let (listener, _) = bind_private_unix_listener(&sock).unwrap();
        let (tx_end, mut rx_end) = UnixStream::pair().unwrap();
        set_nonblocking(tx_end.as_raw_fd()).unwrap();
        let mut engine = MuxEngine::new(
            RelayRole::Client {
                listener: &listener,
                next_stream_id: 1,
                ping_interval: PING_INTERVAL,
                pong_timeout: PONG_TIMEOUT,
            },
            -1,
            tx_end.as_raw_fd(),
        );
        // Empiler d'abord des données volumineuses puis un EOF sur le flux 1,
        // suivis de trames de contrôle PING, PONG, WINDOW et OPEN.
        engine.enqueue_frame(FRAME_DATA, 1, b"payload-1");
        engine.enqueue_frame(FRAME_EOF, 1, &[]);
        engine.enqueue_frame(FRAME_PING, 0, &7u32.to_be_bytes());
        engine.enqueue_frame(FRAME_PONG, 0, &8u32.to_be_bytes());
        engine.enqueue_window(2, 65536);
        engine.enqueue_frame(FRAME_OPEN, 3, &[]);

        engine.flush_mux_out().unwrap();
        assert!(!engine.has_mux_out());
        drop(tx_end);

        let mut raw = Vec::new();
        rx_end.read_to_end(&mut raw).unwrap();
        assert_eq!(&raw[..BANNER.len()], BANNER);
        let mut kinds = Vec::new();
        let mut pos = BANNER.len();
        while pos < raw.len() {
            let kind = raw[pos];
            let len = u32::from_be_bytes([raw[pos + 5], raw[pos + 6], raw[pos + 7], raw[pos + 8]])
                as usize;
            kinds.push(kind);
            pos += FRAME_HEADER_LEN + len;
        }
        assert_eq!(
            kinds,
            vec![
                FRAME_PING,
                FRAME_PONG,
                FRAME_WINDOW,
                FRAME_OPEN,
                FRAME_DATA,
                FRAME_EOF
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn relay_watchdog_stays_alive_on_valid_peer_frames_without_pong() {
        let dir = temp_dir("watchdog-live");
        let client_sock = dir.join("client.sock");
        let (listener, _) = bind_private_unix_listener(&client_sock).unwrap();
        let (client_end, mut peer_end) = UnixStream::pair().unwrap();
        peer_end.write_all(BANNER).unwrap();
        let shutdown = Arc::new(AtomicBool::new(false));
        let shutdown_peer = shutdown.clone();
        let done = Arc::new(AtomicBool::new(false));
        let done_peer = done.clone();
        let peer_thread = thread::spawn(move || {
            // Envoie des trames WINDOW valides (sans PONG) au-delà d'un simple
            // pong_timeout (300 ms) mais sous le plafond dur bidirectionnel (900 ms).
            let mut win = [0u8; FRAME_HEADER_LEN + 4];
            win[0] = FRAME_WINDOW;
            win[1..5].copy_from_slice(&1u32.to_be_bytes());
            win[5..9].copy_from_slice(&4u32.to_be_bytes());
            win[9..13].copy_from_slice(&1024u32.to_be_bytes());
            for _ in 0..5 {
                thread::sleep(Duration::from_millis(80));
                if peer_end.write_all(&win).is_err() {
                    return;
                }
            }
            shutdown_peer.store(true, Ordering::Relaxed);
            // Réveiller poll() sans fermer peer_end avant engine.run() :
            // sous Linux, fermer avec des PING non lus déclenche ECONNRESET.
            let _ = peer_end.write_all(&win);
            let deadline = Instant::now() + Duration::from_secs(2);
            while !done_peer.load(Ordering::Relaxed) && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(10));
            }
        });
        let engine = MuxEngine::new(
            RelayRole::Client {
                listener: &listener,
                next_stream_id: 1,
                ping_interval: Duration::from_millis(60),
                pong_timeout: Duration::from_millis(300),
            },
            client_end.as_raw_fd(),
            client_end.as_raw_fd(),
        );
        let res = engine.run(&shutdown);
        done.store(true, Ordering::Relaxed);
        peer_thread.join().unwrap();
        assert!(
            res.is_ok(),
            "le tunnel vivant ne doit pas expirer : {res:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn relay_watchdog_detects_half_dead_tx_after_hard_pong_ceiling() {
        let dir = temp_dir("watchdog-half-dead");
        let client_sock = dir.join("client.sock");
        let (listener, _) = bind_private_unix_listener(&client_sock).unwrap();
        let (client_end, mut peer_end) = UnixStream::pair().unwrap();
        peer_end.write_all(BANNER).unwrap();
        let shutdown = Arc::new(AtomicBool::new(false));
        let stop_peer = Arc::new(AtomicBool::new(false));
        let stop_peer_bg = stop_peer.clone();
        let peer_thread = thread::spawn(move || {
            let mut win = [0u8; FRAME_HEADER_LEN + 4];
            win[0] = FRAME_WINDOW;
            win[1..5].copy_from_slice(&1u32.to_be_bytes());
            win[5..9].copy_from_slice(&4u32.to_be_bytes());
            win[9..13].copy_from_slice(&1024u32.to_be_bytes());
            while !stop_peer_bg.load(Ordering::Relaxed) {
                if peer_end.write_all(&win).is_err() {
                    break;
                }
                thread::sleep(Duration::from_millis(40));
            }
        });
        let started = Instant::now();
        let engine = MuxEngine::new(
            RelayRole::Client {
                listener: &listener,
                next_stream_id: 1,
                ping_interval: Duration::from_millis(40),
                pong_timeout: Duration::from_millis(120),
            },
            client_end.as_raw_fd(),
            client_end.as_raw_fd(),
        );
        let err = engine.run(&shutdown).unwrap_err();
        stop_peer.store(true, Ordering::Relaxed);
        peer_thread.join().unwrap();
        assert_eq!(err.kind(), ErrorKind::TimedOut);
        assert!(started.elapsed() >= Duration::from_millis(300));
        assert!(started.elapsed() < Duration::from_secs(2));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ctrl_queue_coalesces_pings_and_enforces_hard_bound() {
        let dir = temp_dir("ctrl-bound");
        let sock = dir.join("client.sock");
        let (listener, _) = bind_private_unix_listener(&sock).unwrap();
        let mut engine = MuxEngine::new(
            RelayRole::Client {
                listener: &listener,
                next_stream_id: 1,
                ping_interval: PING_INTERVAL,
                pong_timeout: PONG_TIMEOUT,
            },
            -1,
            -1,
        );
        for seq in 1u32..=10 {
            engine.enqueue_frame(FRAME_PING, 0, &seq.to_be_bytes());
        }
        assert_eq!(engine.mux_out_ctrl.len(), 1);
        assert!(engine.check_mux_out_bounds().is_ok());

        for i in 0..MAX_CTRL_FRAMES {
            engine.enqueue_window(i as u32 + 1, 64);
        }
        let err = engine.check_mux_out_bounds().unwrap_err();
        assert_eq!(err.kind(), ErrorKind::WriteZero);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
