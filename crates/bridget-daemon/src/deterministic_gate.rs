//! Exécution isolée et bornée des portes déterministes (`convergence.gate`, Spec 314).
//!
//! Invariants sécurité et déterminisme :
//! - Aucun shell : `Command::new(&argv[0]).args(&argv[1..])` uniquement.
//! - Environnement nettoyé (`env_clear()`) : seuls quelques chemins système essentiels
//!   (`PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `RUSTUP_HOME`, `CARGO_HOME`) sont
//!   recopiés, jamais de jeton, socket ou variable `BRIDGET_*`.
//! - `stdin` fermé (`Stdio::null()`).
//! - Vérification Git avant/après : `HEAD == expected_commit` et arbre propre avant,
//!   `HEAD` inchangé après — preuve que la porte teste le commit exact que verra `commit_view`.
//! - Timeout dur sur tout le groupe de processus Unix (`setpgid(0, 0)` + `kill(-pgid, SIGKILL)`).
//! - Lecture continue bornée (stdout + stderr) sur threads dédiés pour éviter tout deadlock
//!   sur pipe plein, sortie tronquée proprement en UTF-8 à `MAX_GATE_OUTPUT_BYTES` (8 Kio).

use bridget_transport::protocol::{
    GraphDeterministicGate, MAX_GATE_ARG_BYTES, MAX_GATE_ARGV, MAX_GATE_OUTPUT_BYTES,
    MAX_GATE_TIMEOUT_SECS, MAX_WAKE_PROBE_TIMEOUT_SECS, MIN_GATE_TIMEOUT_SECS, WakeProbeSpec,
};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Résultat fermé d'une exécution de porte déterministe.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GateExecOutput {
    pub passed: bool,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub duration_ms: u64,
    pub output_excerpt: String,
    /// Renseigné uniquement sur panne d'infrastructure / précondition Git (fail-closed).
    pub unavailable_reason: Option<String>,
}

/// Valide la forme d'une porte déterministe avant admission ou exécution.
pub fn validate_gate_spec(gate: &GraphDeterministicGate) -> Result<(), String> {
    if gate.argv.is_empty() || gate.argv.len() > MAX_GATE_ARGV {
        return Err(format!(
            "convergence.gate.argv doit contenir entre 1 et {MAX_GATE_ARGV} arguments."
        ));
    }
    if gate.argv[0].trim().is_empty() {
        return Err("convergence.gate.argv[0] (exécutable) ne peut pas être vide.".into());
    }
    let exe_base = Path::new(gate.argv[0].trim())
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(
        exe_base.as_str(),
        "sh" | "bash"
            | "zsh"
            | "dash"
            | "ksh"
            | "fish"
            | "csh"
            | "tcsh"
            | "cmd"
            | "cmd.exe"
            | "powershell"
            | "pwsh"
    ) {
        return Err(format!(
            "convergence.gate.argv[0] ne peut pas être un shell ('{}') : déclarez directement l'exécutable et ses arguments.",
            gate.argv[0]
        ));
    }
    for (idx, arg) in gate.argv.iter().enumerate() {
        if arg.len() > MAX_GATE_ARG_BYTES {
            return Err(format!(
                "convergence.gate.argv[{idx}] dépasse la borne de {MAX_GATE_ARG_BYTES} octets."
            ));
        }
        if arg.chars().any(bridget_core::is_disallowed_control) || arg.contains('\0') {
            return Err(format!(
                "convergence.gate.argv[{idx}] contient un caractère de contrôle interdit."
            ));
        }
    }
    if !(MIN_GATE_TIMEOUT_SECS..=MAX_GATE_TIMEOUT_SECS).contains(&gate.timeout_secs) {
        return Err(format!(
            "convergence.gate.timeout_secs doit être compris entre {MIN_GATE_TIMEOUT_SECS} et {MAX_GATE_TIMEOUT_SECS} secondes."
        ));
    }
    Ok(())
}

const TRUNCATION_MARKER: &str = "[sortie tronquée]";
/// Marge fixe en octets normalisés lorsqu'une sortie de porte a été tronquée à
/// `MAX_GATE_OUTPUT_BYTES` (8 Kio) : absorbe la dérive du point de coupure causée
/// par la longueur variable des durées en début de sortie (ex. `0.245ms` vs `0.243625ms`).
const TRUNCATED_FINGERPRINT_BYTE_BUDGET: usize = 6144;

fn is_numeric_duration_value(core: &str) -> bool {
    !core.is_empty()
        && core.chars().any(|c| c.is_ascii_digit())
        && core.chars().all(|c| c.is_ascii_digit() || c == '.')
}

fn is_duration_label(core: &str) -> bool {
    matches!(
        core,
        "duration_ms"
            | "duration_s"
            | "duration"
            | "elapsed_ms"
            | "elapsed_s"
            | "elapsed"
            | "time_ms"
            | "latency_ms"
            | "took"
    )
}

fn normalize_gate_line(line: &str) -> String {
    let mut out = Vec::new();
    let mut prev_core = String::new();
    for tok in line.split_whitespace() {
        let lower = tok.to_ascii_lowercase();
        let core =
            lower.trim_matches(|c: char| matches!(c, '(' | ')' | '[' | ']' | ',' | ';' | ':'));
        let has_dur_suffix = (core.ends_with("ms")
            && core.len() > 2
            && is_numeric_duration_value(&core[..core.len() - 2]))
            || (core.ends_with("us")
                && core.len() > 2
                && is_numeric_duration_value(&core[..core.len() - 2]))
            || (core.ends_with("µs")
                && core.len() > "µs".len()
                && is_numeric_duration_value(&core[..core.len() - "µs".len()]))
            || (core.ends_with("ns")
                && core.len() > 2
                && is_numeric_duration_value(&core[..core.len() - 2]))
            || (core.ends_with('s')
                && core.len() > 1
                && is_numeric_duration_value(&core[..core.len() - 1]));
        let is_labeled_duration = is_duration_label(&prev_core) && is_numeric_duration_value(core);
        let next_prev = core.to_string();
        if has_dur_suffix || is_labeled_duration {
            out.push("<dur>".to_string());
        } else if let Some((k, v)) = core.split_once('=')
            && is_duration_label(k)
            && is_numeric_duration_value(v)
        {
            out.push(format!("{k}=<dur>"));
        } else {
            out.push(lower);
        }
        prev_core = next_prev;
    }
    out.join(" ")
}

/// Empreinte normalisée pour la détection de stagnation/oscillation sur échec de porte.
/// Préfixée par `gate:{exit_code}:` pour distinguer les échecs déterministes des verdicts LLM,
/// en neutralisant les durées volatiles (`0.14s`, `128ms`, `42µs`, `duration_ms 3252.42`),
/// l'ordre parallèle des lignes (sortie complète) et la dérive de frontière sur `[sortie tronquée]`.
pub fn gate_failure_fingerprint(exit_code: Option<i32>, timed_out: bool, output: &str) -> String {
    let code_tag = if timed_out {
        "timeout".to_string()
    } else {
        exit_code
            .map(|c| c.to_string())
            .unwrap_or_else(|| "none".to_string())
    };
    let trimmed = output.trim_end();
    let (body, was_truncated) = match trimmed.strip_suffix(TRUNCATION_MARKER) {
        Some(prefix) => {
            let prefix = prefix.trim_end();
            // Retirer la dernière ligne potentiellement coupée au milieu d'un mot
            // lors de la troncature brute à MAX_GATE_OUTPUT_BYTES.
            let complete = match prefix.rsplit_once('\n') {
                Some((head, _)) => head,
                None => prefix,
            };
            (complete, true)
        }
        None => (trimmed, false),
    };
    let mut lines: Vec<String> = body
        .lines()
        .map(normalize_gate_line)
        .filter(|l| !l.is_empty())
        .collect();
    let normalized = if was_truncated {
        let mut kept = String::new();
        for line in lines {
            if kept.is_empty() && line.len() > TRUNCATED_FINGERPRINT_BYTE_BUDGET {
                let mut end = TRUNCATED_FINGERPRINT_BYTE_BUDGET;
                while end > 0 && !line.is_char_boundary(end) {
                    end -= 1;
                }
                kept.push_str(&line[..end]);
                break;
            }
            let extra = if kept.is_empty() {
                line.len()
            } else {
                line.len() + 1
            };
            if !kept.is_empty() && kept.len() + extra > TRUNCATED_FINGERPRINT_BYTE_BUDGET {
                break;
            }
            if !kept.is_empty() {
                kept.push('\n');
            }
            kept.push_str(&line);
        }
        kept
    } else {
        lines.sort_unstable();
        lines.join("\n")
    };
    let payload = format!("gate:{code_tag}:{normalized}");
    format!("{:x}", Sha256::digest(payload.as_bytes()))
}

/// Construit un `PATH` assaini pour les portes deterministes :
/// conserve l'ordre du `PATH` courant du service, puis complete en fin de liste
/// avec les dossiers d'outils utilisateur et systeme standards (`~/.local/bin`,
/// `~/.cargo/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `/bin`)
/// afin qu'un LaunchAgent macOS ou un service systemd minimal trouve `node`,
/// `cargo` ou `python3` sans jamais ajouter de chemin relatif ni de secret.
pub(crate) fn build_sanitized_gate_path() -> String {
    let mut entries: Vec<String> = Vec::new();
    let mut push_unique = |candidate: String| {
        let trimmed = candidate.trim();
        if trimmed.is_empty() || !Path::new(trimmed).is_absolute() {
            return;
        }
        if !entries.iter().any(|existing| existing == trimmed) {
            entries.push(trimmed.to_string());
        }
    };
    if let Ok(current) = std::env::var("PATH") {
        for part in current.split(':') {
            push_unique(part.to_string());
        }
    }
    if let Ok(home) = std::env::var("HOME")
        && !home.trim().is_empty()
        && Path::new(home.trim()).is_absolute()
    {
        for rel in [".local/bin", ".cargo/bin"] {
            let dir = Path::new(home.trim()).join(rel);
            if dir.is_dir() {
                push_unique(dir.to_string_lossy().into_owned());
            }
        }
    }
    for sys_dir in [
        "/opt/homebrew/bin",
        "/opt/homebrew/sbin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
    ] {
        if Path::new(sys_dir).is_dir() || matches!(sys_dir, "/usr/local/bin" | "/usr/bin" | "/bin")
        {
            push_unique(sys_dir.to_string());
        }
    }
    if entries.is_empty() {
        "/usr/local/bin:/usr/bin:/bin".to_string()
    } else {
        entries.join(":")
    }
}

/// Retourne `(venv_dir, venv_bin)` si `dir/.venv/bin` est un dossier réel (sans lien
/// symbolique) confiné dans `dir`. Permet aux portes `pytest`/`python3` d'utiliser le
/// `.venv` du dossier de travail sans traverser de lien externe.
fn local_venv_paths(dir: &Path) -> Option<(std::path::PathBuf, std::path::PathBuf)> {
    let venv = dir.join(".venv");
    let bin = venv.join("bin");
    let venv_meta = std::fs::symlink_metadata(&venv).ok()?;
    let bin_meta = std::fs::symlink_metadata(&bin).ok()?;
    if !venv_meta.file_type().is_dir() || !bin_meta.file_type().is_dir() {
        return None;
    }
    let canon_dir = dir.canonicalize().ok()?;
    let canon_venv = venv.canonicalize().ok()?;
    let canon_bin = bin.canonicalize().ok()?;
    if !canon_venv.starts_with(&canon_dir) || !canon_bin.starts_with(&canon_venv) {
        return None;
    }
    Some((canon_venv, canon_bin))
}

fn sanitize_env_for_gate(cmd: &mut Command) {
    sanitize_env_for_gate_in_dir(cmd, None);
}

fn sanitize_env_for_gate_in_dir(cmd: &mut Command, dir: Option<&Path>) {
    cmd.env_clear();
    const ALLOWED_KEYS: &[&str] = &[
        "HOME",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "RUSTUP_HOME",
        "CARGO_HOME",
        "CARGO_TARGET_DIR",
        "TERM",
    ];
    for key in ALLOWED_KEYS {
        if let Ok(val) = std::env::var(key)
            && !val.is_empty()
        {
            cmd.env(key, val);
        }
    }
    let base_path = build_sanitized_gate_path();
    if let Some((venv_dir, venv_bin)) = dir.and_then(local_venv_paths) {
        cmd.env("PATH", format!("{}:{base_path}", venv_bin.display()));
        cmd.env("VIRTUAL_ENV", venv_dir);
    } else {
        cmd.env("PATH", base_path);
    }
}

fn git_head_sha(dir: &Path) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.args(["rev-parse", "HEAD"])
        .current_dir(dir)
        .stdin(Stdio::null());
    sanitize_env_for_gate(&mut cmd);
    let output = cmd
        .output()
        .map_err(|e| format!("git_rev_parse_failed:{e}"))?;
    if !output.status.success() {
        return Err("git_head_unreadable".into());
    }
    let sha = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if sha.len() != 40 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("git_head_invalid".into());
    }
    Ok(sha)
}

fn git_worktree_is_clean(dir: &Path) -> Result<bool, String> {
    let mut cmd = Command::new("git");
    cmd.args(["status", "--porcelain", "--untracked-files=normal"])
        .current_dir(dir)
        .stdin(Stdio::null());
    sanitize_env_for_gate(&mut cmd);
    let output = cmd.output().map_err(|e| format!("git_status_failed:{e}"))?;
    if !output.status.success() {
        return Err("git_status_unreadable".into());
    }
    Ok(output.stdout.iter().all(|b| b.is_ascii_whitespace()))
}

/// Script de préparation de la porte : `.bridget/prepare-gate`, fichier régulier exécutable
/// du dépôt (jamais un lien). Il ne doit écrire que dans des chemins ignorés par Git.
fn prepare_gate_script(dir: &Path) -> Option<String> {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join(".bridget").join("prepare-gate");
    let meta = std::fs::symlink_metadata(&path).ok()?;
    (meta.file_type().is_file() && meta.permissions().mode() & 0o111 != 0)
        .then(|| "./.bridget/prepare-gate".to_string())
}

/// Marque la partie centrale retirée d'une sortie trop longue.
const OMITTED_MIDDLE_MARKER: &str = "\n[… partie centrale de la sortie omise …]\n";

/// Lit un flux en continu jusqu'à EOF en conservant au plus `cap` octets, afin
/// qu'une commande bavarde ne bloque jamais sur un tube plein. Garde le début
/// (un quart) et la fin (trois quarts) : les détails d'échec et le résumé des
/// outils de test (node --test, cargo test, pytest) sont écrits à la fin.
fn drain_bounded<R: Read>(mut reader: R, cap: usize) -> (Vec<u8>, bool) {
    let head_cap = cap / 4;
    let tail_cap = cap.saturating_sub(head_cap);
    let mut head = Vec::with_capacity(head_cap.min(4096));
    let mut tail = std::collections::VecDeque::with_capacity(tail_cap.min(4096));
    let mut truncated = false;
    let mut buf = [0u8; 4096];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let mut chunk = &buf[..n];
                if head.len() < head_cap {
                    let take = (head_cap - head.len()).min(chunk.len());
                    head.extend_from_slice(&chunk[..take]);
                    chunk = &chunk[take..];
                }
                for &byte in chunk {
                    if tail.len() == tail_cap {
                        tail.pop_front();
                        truncated = true;
                    }
                    tail.push_back(byte);
                }
            }
            Err(_) => break,
        }
    }
    if truncated {
        // Repartir d'une frontière de ligne pour ne pas couper un caractère ni un message.
        if let Some(start) = tail.iter().position(|&b| b == b'\n') {
            tail.drain(..=start);
        }
        head.extend_from_slice(OMITTED_MIDDLE_MARKER.as_bytes());
    }
    head.extend(tail);
    (head, truncated)
}

fn format_bounded_output(stdout: &[u8], stderr: &[u8], truncated: bool) -> String {
    let out_s = String::from_utf8_lossy(stdout);
    let err_s = String::from_utf8_lossy(stderr);
    let mut combined = String::new();
    if !out_s.trim().is_empty() {
        combined.push_str(out_s.trim_end());
    }
    if !err_s.trim().is_empty() {
        if !combined.is_empty() {
            combined.push_str("\n--- stderr ---\n");
        }
        combined.push_str(err_s.trim_end());
    }
    let suffix = if truncated {
        "\n[sortie tronquée]"
    } else {
        ""
    };
    let budget = MAX_GATE_OUTPUT_BYTES.saturating_sub(suffix.len() + OMITTED_MIDDLE_MARKER.len());
    if combined.len() > budget {
        // Début et fin conservés, comme pour chaque flux : la fin porte les échecs.
        let mut head_end = budget / 4;
        while head_end > 0 && !combined.is_char_boundary(head_end) {
            head_end -= 1;
        }
        let mut tail_start = combined.len() - (budget - head_end);
        while tail_start < combined.len() && !combined.is_char_boundary(tail_start) {
            tail_start += 1;
        }
        combined = format!(
            "{}{OMITTED_MIDDLE_MARKER}{}",
            &combined[..head_end],
            &combined[tail_start..]
        );
        combined.push_str("\n[sortie tronquée]");
    } else if truncated {
        combined.push_str(suffix);
    }
    combined
}

/// Exécute une porte déterministe `argv` dans `dir` après vérification de `expected_commit`
/// et d'un arbre Git propre, avec environnement nettoyé, groupe de processus Unix isolé
/// et timeout dur.
pub fn execute_gate_in_dir(
    dir: &Path,
    expected_commit: &str,
    argv: &[String],
    timeout_secs: u64,
) -> GateExecOutput {
    let gate = GraphDeterministicGate {
        argv: argv.to_vec(),
        timeout_secs,
    };
    if let Err(reason) = validate_gate_spec(&gate) {
        return GateExecOutput {
            passed: false,
            exit_code: None,
            timed_out: false,
            duration_ms: 0,
            output_excerpt: String::new(),
            unavailable_reason: Some(format!("gate_spec_invalid:{reason}")),
        };
    }
    if !dir.is_dir() {
        return GateExecOutput {
            passed: false,
            exit_code: None,
            timed_out: false,
            duration_ms: 0,
            output_excerpt: String::new(),
            unavailable_reason: Some("gate_worktree_missing".into()),
        };
    }
    match git_head_sha(dir) {
        Ok(head) if head.eq_ignore_ascii_case(expected_commit) => {}
        Ok(head) => {
            return GateExecOutput {
                passed: false,
                exit_code: None,
                timed_out: false,
                duration_ms: 0,
                output_excerpt: String::new(),
                unavailable_reason: Some(format!(
                    "gate_head_mismatch: attendu {expected_commit}, observé {head}"
                )),
            };
        }
        Err(reason) => {
            return GateExecOutput {
                passed: false,
                exit_code: None,
                timed_out: false,
                duration_ms: 0,
                output_excerpt: String::new(),
                unavailable_reason: Some(reason),
            };
        }
    }
    match git_worktree_is_clean(dir) {
        Ok(true) => {}
        Ok(false) => {
            return GateExecOutput {
                passed: false,
                exit_code: None,
                timed_out: false,
                duration_ms: 0,
                output_excerpt: String::new(),
                unavailable_reason: Some(
                    "gate_worktree_dirty: modifications non commitées avant la porte déterministe"
                        .into(),
                ),
            };
        }
        Err(reason) => {
            return GateExecOutput {
                passed: false,
                exit_code: None,
                timed_out: false,
                duration_ms: 0,
                output_excerpt: String::new(),
                unavailable_reason: Some(reason),
            };
        }
    }

    let started = Instant::now();
    // Préparation déclarée par le projet (modules compilés, dépendances, données) : lancée
    // juste avant la commande, dans le même délai, environnement et groupe de processus.
    let prepared_argv;
    let argv = match prepare_gate_script(dir) {
        Some(script) => {
            prepared_argv = [
                vec![
                    "/bin/sh".to_string(),
                    "-c".to_string(),
                    "\"$0\" && if [ -d \"$PWD/.venv/bin\" ] && [ ! -L \"$PWD/.venv\" ] && [ ! -L \"$PWD/.venv/bin\" ]; then PATH=\"$PWD/.venv/bin:$PATH\"; VIRTUAL_ENV=\"$PWD/.venv\"; export PATH VIRTUAL_ENV; fi; exec \"$@\""
                        .to_string(),
                    script,
                ],
                argv.to_vec(),
            ]
            .concat();
            prepared_argv.as_slice()
        }
        None => argv,
    };
    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..])
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    sanitize_env_for_gate_in_dir(&mut cmd, Some(dir));

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: `setpgid(0, 0)` est async-signal-safe (POSIX) et isole la commande et
        // ses petits-enfants dans un groupe dédié afin de garantir un arrêt propre au timeout.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setpgid(0, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(error) => {
            let prog_display: String = argv[0].trim().chars().take(80).collect();
            let reason = if error.kind() == std::io::ErrorKind::NotFound {
                format!(
                    "gate_spawn_failed: executable '{}' introuvable dans le PATH de cette machine ({error}) ; dossier de travail present ; cibler une machine disposant de cet outil via machine_id ou installer '{}' dans ~/.local/bin ou /opt/homebrew/bin",
                    prog_display, prog_display
                )
            } else {
                format!(
                    "gate_spawn_failed: lancement de '{}' impossible ({error})",
                    prog_display
                )
            };
            return GateExecOutput {
                passed: false,
                exit_code: None,
                timed_out: false,
                duration_ms: started.elapsed().as_millis() as u64,
                output_excerpt: String::new(),
                unavailable_reason: Some(reason),
            };
        }
    };

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let (out_tx, out_rx) = std::sync::mpsc::channel();
    let _out_handle = std::thread::spawn(move || {
        let res = stdout_pipe
            .map(|p| drain_bounded(p, MAX_GATE_OUTPUT_BYTES))
            .unwrap_or_else(|| (Vec::new(), false));
        let _ = out_tx.send(res);
    });
    let (err_tx, err_rx) = std::sync::mpsc::channel();
    let _err_handle = std::thread::spawn(move || {
        let res = stderr_pipe
            .map(|p| drain_bounded(p, MAX_GATE_OUTPUT_BYTES))
            .unwrap_or_else(|| (Vec::new(), false));
        let _ = err_tx.send(res);
    });

    let child_pid = child.id();
    let kill_group = || {
        #[cfg(unix)]
        {
            let pgid = child_pid as libc::pid_t;
            // SAFETY: envoi de SIGKILL au groupe isolé créé par pre_exec.
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
            }
        }
    };

    let deadline = started + Duration::from_secs(timeout_secs);
    let mut timed_out = false;
    let mut wait_error: Option<String> = None;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                // Nettoyer aussi d'éventuels petits-enfants ayant hérité de stdout/stderr.
                kill_group();
                break Some(st);
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    kill_group();
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(error) => {
                wait_error = Some(format!("gate_wait_failed:{error}"));
                kill_group();
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };

    let pipe_grace = Duration::from_secs(2);
    let (stdout_bytes, out_trunc) = out_rx.recv_timeout(pipe_grace).unwrap_or_default();
    let (stderr_bytes, err_trunc) = err_rx.recv_timeout(pipe_grace).unwrap_or_default();
    let duration_ms = started.elapsed().as_millis() as u64;
    let output_excerpt =
        format_bounded_output(&stdout_bytes, &stderr_bytes, out_trunc || err_trunc);

    if let Some(reason) = wait_error {
        return GateExecOutput {
            passed: false,
            exit_code: None,
            timed_out,
            duration_ms,
            output_excerpt,
            unavailable_reason: Some(reason),
        };
    }

    // Vérifier que la porte n'a altéré ni HEAD ni l'arbre de travail pendant son exécution.
    match git_head_sha(dir) {
        Ok(head_after) if head_after.eq_ignore_ascii_case(expected_commit) => {}
        Ok(head_after) => {
            return GateExecOutput {
                passed: false,
                exit_code: status.and_then(|s| s.code()),
                timed_out,
                duration_ms,
                output_excerpt,
                unavailable_reason: Some(format!(
                    "gate_head_mutated: attendu {expected_commit}, observé {head_after}"
                )),
            };
        }
        Err(reason) => {
            return GateExecOutput {
                passed: false,
                exit_code: status.and_then(|s| s.code()),
                timed_out,
                duration_ms,
                output_excerpt,
                unavailable_reason: Some(reason),
            };
        }
    }
    match git_worktree_is_clean(dir) {
        Ok(true) => {}
        Ok(false) => {
            return GateExecOutput {
                passed: false,
                exit_code: status.and_then(|s| s.code()),
                timed_out,
                duration_ms,
                output_excerpt,
                unavailable_reason: Some(
                    "gate_worktree_mutated: la porte déterministe a modifié le worktree pendant son exécution"
                        .into(),
                ),
            };
        }
        Err(reason) => {
            return GateExecOutput {
                passed: false,
                exit_code: status.and_then(|s| s.code()),
                timed_out,
                duration_ms,
                output_excerpt,
                unavailable_reason: Some(reason),
            };
        }
    }

    let exit_code = status.and_then(|s| s.code());
    let passed = !timed_out && exit_code == Some(0);
    GateExecOutput {
        passed,
        exit_code,
        timed_out,
        duration_ms,
        output_excerpt,
        unavailable_reason: None,
    }
}

/// Résultat borné d'une sonde déterministe `bridget_wake` (0 jeton LLM).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeExecOutput {
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub duration_ms: u64,
    pub output_excerpt: String,
    pub digest: String,
    pub spawn_error: Option<String>,
}

/// Valide la forme d'une sonde `bridget_wake` (aucun shell, bornes argv/timeout/cwd).
pub fn validate_wake_probe(probe: &WakeProbeSpec) -> Result<(), String> {
    if !(1..=MAX_WAKE_PROBE_TIMEOUT_SECS).contains(&probe.timeout_secs) {
        return Err(format!(
            "probe.timeout_secs doit être compris entre 1 et {MAX_WAKE_PROBE_TIMEOUT_SECS} secondes."
        ));
    }
    let as_gate = GraphDeterministicGate {
        argv: probe.argv.clone(),
        timeout_secs: probe.timeout_secs.max(MIN_GATE_TIMEOUT_SECS),
    };
    validate_gate_spec(&as_gate).map_err(|err| err.replace("convergence.gate.", "probe."))?;
    if let Some(cwd) = probe.cwd.as_deref() {
        let trimmed = cwd.trim();
        if trimmed.is_empty()
            || trimmed.len() > 4096
            || !Path::new(trimmed).is_absolute()
            || trimmed.chars().any(bridget_core::is_disallowed_control)
            || trimmed.contains('\0')
        {
            return Err("probe.cwd doit être un chemin absolu valide (<= 4096 octets).".into());
        }
    }
    if let Some(fallback) = probe.fallback_after_secs
        && !(bridget_transport::protocol::MIN_WAKE_FALLBACK_SECS
            ..=bridget_transport::protocol::MAX_WAKE_FALLBACK_SECS)
            .contains(&fallback)
    {
        return Err(format!(
            "probe.fallback_after_secs doit être compris entre {} et {} secondes.",
            bridget_transport::protocol::MIN_WAKE_FALLBACK_SECS,
            bridget_transport::protocol::MAX_WAKE_FALLBACK_SECS
        ));
    }
    Ok(())
}

/// Exécute une sonde déterministe `bridget_wake` sans shell ni précondition Git,
/// avec environnement nettoyé, groupe de processus isolé et timeout dur (`<= 60s`).
pub fn execute_wake_probe(probe: &WakeProbeSpec) -> ProbeExecOutput {
    let make_digest = |exit_code: Option<i32>,
                       timed_out: bool,
                       spawn_error: Option<&str>,
                       excerpt: &str|
     -> String {
        let payload = format!(
            "probe:{}:{}:{}:{}",
            exit_code
                .map(|c| c.to_string())
                .unwrap_or_else(|| "none".to_string()),
            timed_out,
            spawn_error.unwrap_or(""),
            excerpt
        );
        format!("{:x}", Sha256::digest(payload.as_bytes()))
    };

    if let Err(reason) = validate_wake_probe(probe) {
        let err = format!("probe_spec_invalid:{reason}");
        let digest = make_digest(None, false, Some(&err), "");
        return ProbeExecOutput {
            exit_code: None,
            timed_out: false,
            duration_ms: 0,
            output_excerpt: String::new(),
            digest,
            spawn_error: Some(err),
        };
    }

    let started = Instant::now();
    let mut cmd = Command::new(&probe.argv[0]);
    cmd.args(&probe.argv[1..])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(cwd) = probe.cwd.as_deref() {
        let dir = Path::new(cwd);
        if !dir.is_dir() {
            let err = format!(
                "probe_cwd_missing:{cwd} (absent de la machine maître de Bridget, où la sonde s'exécute)"
            );
            let digest = make_digest(None, false, Some(&err), "");
            return ProbeExecOutput {
                exit_code: None,
                timed_out: false,
                duration_ms: 0,
                output_excerpt: String::new(),
                digest,
                spawn_error: Some(err),
            };
        }
        cmd.current_dir(dir);
    }
    sanitize_env_for_gate(&mut cmd);

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: `setpgid(0, 0)` est async-signal-safe (POSIX) et isole la sonde dans un groupe dédié.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setpgid(0, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(error) => {
            let err = format!(
                "probe_spawn_failed:{error} (sur la machine maître de Bridget, où la sonde s'exécute)"
            );
            let digest = make_digest(None, false, Some(&err), "");
            return ProbeExecOutput {
                exit_code: None,
                timed_out: false,
                duration_ms: started.elapsed().as_millis() as u64,
                output_excerpt: String::new(),
                digest,
                spawn_error: Some(err),
            };
        }
    };

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let (out_tx, out_rx) = std::sync::mpsc::channel();
    let _out_handle = std::thread::spawn(move || {
        let res = stdout_pipe
            .map(|p| drain_bounded(p, MAX_GATE_OUTPUT_BYTES))
            .unwrap_or_else(|| (Vec::new(), false));
        let _ = out_tx.send(res);
    });
    let (err_tx, err_rx) = std::sync::mpsc::channel();
    let _err_handle = std::thread::spawn(move || {
        let res = stderr_pipe
            .map(|p| drain_bounded(p, MAX_GATE_OUTPUT_BYTES))
            .unwrap_or_else(|| (Vec::new(), false));
        let _ = err_tx.send(res);
    });

    let child_pid = child.id();
    let kill_group = || {
        #[cfg(unix)]
        {
            let pgid = child_pid as libc::pid_t;
            // SAFETY: envoi de SIGKILL au groupe isolé créé par pre_exec.
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
            }
        }
    };

    let deadline = started + Duration::from_secs(probe.timeout_secs);
    let mut timed_out = false;
    let mut wait_error: Option<String> = None;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                kill_group();
                break Some(st);
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    kill_group();
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(error) => {
                wait_error = Some(format!("probe_wait_failed:{error}"));
                kill_group();
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };

    let pipe_grace = Duration::from_secs(2);
    let (stdout_bytes, out_trunc) = out_rx.recv_timeout(pipe_grace).unwrap_or_default();
    let (stderr_bytes, err_trunc) = err_rx.recv_timeout(pipe_grace).unwrap_or_default();
    let duration_ms = started.elapsed().as_millis() as u64;
    let output_excerpt =
        format_bounded_output(&stdout_bytes, &stderr_bytes, out_trunc || err_trunc);
    let exit_code = status.and_then(|s| s.code());
    let digest = make_digest(exit_code, timed_out, wait_error.as_deref(), &output_excerpt);
    ProbeExecOutput {
        exit_code,
        timed_out,
        duration_ms,
        output_excerpt,
        digest,
        spawn_error: wait_error,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDirGuard(std::path::PathBuf);
    impl TempDirGuard {
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn init_temp_git_repo() -> (TempDirGuard, String) {
        let dir = TempDirGuard(std::env::temp_dir().join(format!(
            "bridget-gate-test-{}",
            uuid::Uuid::new_v4().simple()
        )));
        std::fs::create_dir_all(dir.path()).unwrap();
        let run = |args: &[&str]| {
            let st = Command::new("git")
                .args(args)
                .current_dir(dir.path())
                .status()
                .unwrap();
            assert!(st.success(), "git {args:?} failed");
        };
        run(&["init", "-q"]);
        run(&["config", "user.email", "test@bridget.local"]);
        run(&["config", "user.name", "Bridget Test"]);
        std::fs::write(dir.path().join("README.md"), "hello\n").unwrap();
        run(&["add", "README.md"]);
        run(&["commit", "-q", "-m", "init"]);
        let sha = git_head_sha(dir.path()).unwrap();
        (dir, sha)
    }

    #[test]
    fn script_de_preparation_installe_ce_qui_manque_avant_les_tests() {
        let (dir, _) = init_temp_git_repo();
        std::fs::create_dir_all(dir.path().join(".bridget")).unwrap();
        std::fs::write(dir.path().join(".gitignore"), "build/\n").unwrap();
        let script = dir.path().join(".bridget/prepare-gate");
        std::fs::write(
            &script,
            "#!/bin/sh\nmkdir -p build && touch build/module.node\n",
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        for args in [
            &["add", ".gitignore", ".bridget/prepare-gate"][..],
            &["commit", "-q", "-m", "preparation"][..],
        ] {
            assert!(
                Command::new("git")
                    .args(args)
                    .current_dir(dir.path())
                    .status()
                    .unwrap()
                    .success()
            );
        }
        let sha = git_head_sha(dir.path()).unwrap();
        let check = [
            "python3".to_string(),
            "-c".to_string(),
            "import os,sys; sys.exit(0 if os.path.exists('build/module.node') else 3)".to_string(),
        ];
        let out = execute_gate_in_dir(dir.path(), &sha, &check, 20);
        assert!(out.passed, "{out:?}");
    }

    #[test]
    fn prepare_gate_active_le_venv_local_dans_path() {
        let (dir, _) = init_temp_git_repo();
        std::fs::create_dir_all(dir.path().join(".bridget")).unwrap();
        std::fs::write(dir.path().join(".gitignore"), ".venv/\n").unwrap();
        let script = dir.path().join(".bridget/prepare-gate");
        std::fs::write(
            &script,
            "#!/bin/sh\nmkdir -p .venv/bin\nprintf '#!/bin/sh\\necho venv-ok\\n' > .venv/bin/fake-pytest\nchmod +x .venv/bin/fake-pytest\n",
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        for args in [
            &["add", ".gitignore", ".bridget/prepare-gate"][..],
            &["commit", "-q", "-m", "prepare venv"][..],
        ] {
            assert!(
                Command::new("git")
                    .args(args)
                    .current_dir(dir.path())
                    .status()
                    .unwrap()
                    .success()
            );
        }
        let sha = git_head_sha(dir.path()).unwrap();
        let out = execute_gate_in_dir(dir.path(), &sha, &["fake-pytest".to_string()], 20);
        assert!(out.passed, "{out:?}");
        assert!(out.output_excerpt.contains("venv-ok"), "{out:?}");
    }

    #[test]
    fn spec314_gate_pass_and_fail_on_clean_commit() {
        let (dir, sha) = init_temp_git_repo();
        let ok = execute_gate_in_dir(
            dir.path(),
            &sha,
            &["/usr/bin/env".into(), "true".into()],
            10,
        );
        assert!(ok.passed, "{ok:?}");
        assert_eq!(ok.exit_code, Some(0));
        assert!(ok.unavailable_reason.is_none());

        let fail = execute_gate_in_dir(
            dir.path(),
            &sha,
            &[
                "python3".into(),
                "-c".into(),
                "import sys; sys.stderr.write('fail_msg\\n'); sys.exit(2)".into(),
            ],
            10,
        );
        assert!(!fail.passed);
        assert_eq!(fail.exit_code, Some(2));
        assert!(fail.output_excerpt.contains("fail_msg"));
        assert!(fail.unavailable_reason.is_none());

        // Un shell explicite dans argv[0] est refusé fail-closed.
        let shell_refused = execute_gate_in_dir(
            dir.path(),
            &sha,
            &["/bin/sh".into(), "-c".into(), "true".into()],
            10,
        );
        assert!(!shell_refused.passed);
        assert!(
            shell_refused
                .unavailable_reason
                .as_deref()
                .is_some_and(|r| r.contains("shell"))
        );
    }

    #[test]
    fn spec314_gate_refuses_dirty_worktree_and_mismatched_head() {
        let (dir, sha) = init_temp_git_repo();
        let bad_sha = "0".repeat(40);
        let mismatch = execute_gate_in_dir(dir.path(), &bad_sha, &["/usr/bin/true".into()], 10);
        assert!(!mismatch.passed);
        assert!(
            mismatch
                .unavailable_reason
                .as_deref()
                .is_some_and(|r| r.starts_with("gate_head_mismatch"))
        );

        std::fs::write(dir.path().join("dirty.txt"), "uncommitted").unwrap();
        let dirty = execute_gate_in_dir(dir.path(), &sha, &["/usr/bin/true".into()], 10);
        assert!(!dirty.passed);
        assert!(
            dirty
                .unavailable_reason
                .as_deref()
                .is_some_and(|r| r.starts_with("gate_worktree_dirty"))
        );
    }

    #[test]
    fn spec314_gate_strips_bridget_env_and_kills_process_group_on_timeout() {
        let (dir, sha) = init_temp_git_repo();
        let env_check = execute_gate_in_dir(
            dir.path(),
            &sha,
            &[
                "python3".into(),
                "-c".into(),
                "import os, sys; bad=[k for k in os.environ if k.startswith('BRIDGET_')]; sys.exit(0 if not bad else 3)".into(),
            ],
            10,
        );
        assert!(env_check.passed, "{env_check:?}");

        let res = execute_gate_in_dir(
            dir.path(),
            &sha,
            &[
                "python3".into(),
                "-c".into(),
                "import subprocess, time; subprocess.Popen(['sleep', '30']); time.sleep(30)".into(),
            ],
            5,
        );
        assert!(!res.passed);
        assert!(res.timed_out, "{res:?}");
        assert!(
            res.duration_ms < 8000,
            "timeout must kill child group promptly: {}ms",
            res.duration_ms
        );

        // P1-2 : petit-enfant conservant stdout ouvert après sortie 0 du parent -> aucun blocage.
        let orphan_pipe = execute_gate_in_dir(
            dir.path(),
            &sha,
            &[
                "python3".into(),
                "-c".into(),
                "import subprocess; subprocess.Popen(['sleep', '30'])".into(),
            ],
            10,
        );
        assert!(orphan_pipe.passed, "{orphan_pipe:?}");
        assert!(
            orphan_pipe.duration_ms < 4000,
            "grandchild holding stdout must be killed promptly: {}ms",
            orphan_pipe.duration_ms
        );

        // P1-1 : une porte qui modifie un fichier suivi échoue en fail-closed (gate_worktree_mutated).
        let mutated = execute_gate_in_dir(
            dir.path(),
            &sha,
            &[
                "python3".into(),
                "-c".into(),
                "open('README.md', 'a').write('mutated\\n')".into(),
            ],
            10,
        );
        assert!(!mutated.passed);
        assert!(
            mutated
                .unavailable_reason
                .as_deref()
                .is_some_and(|r| r.starts_with("gate_worktree_mutated")),
            "{mutated:?}"
        );
    }

    #[test]
    fn spec314_gate_fingerprint_normalizes_durations_and_prefixes_gate() {
        let a = gate_failure_fingerprint(Some(1), false, "FAIL test_x in 0.14s (12ms)");
        let b = gate_failure_fingerprint(Some(1), false, "fail   test_x in 2.91s (450ms)");
        let c = gate_failure_fingerprint(Some(2), false, "fail test_x in 2.91s (450ms)");
        assert_eq!(a, b);
        assert_ne!(a, c);
    }

    #[test]
    fn spec398_gate_fingerprint_normalizes_node_test_duration_ms_and_truncation_drift() {
        let filler_a = "✔ test_ok (0.245ms)\n".repeat(120);
        let filler_b = "✔ test_ok (123.456789ms)\n".repeat(120);
        let tail_common = "ℹ tests 41\nℹ pass 34\nℹ fail 7\n";
        let err_block = "Error: Noyau Rust indisponible MODULE_NOT_FOUND\n".repeat(80);
        let run1 = format!(
            "{filler_a}{tail_common}ℹ duration_ms 3252.421209\n{err_block}    at (file:///repo/.worktre\n[sortie tronquée]"
        );
        let run2 = format!(
            "{filler_b}{tail_common}ℹ duration_ms 3311.023375\n{err_block}    at (file:///repo/.worktrees/bc\n[sortie tronquée]"
        );
        let progress = format!(
            "{filler_b}ℹ tests 41\nℹ pass 35\nℹ fail 6\nℹ duration_ms 3311.023375\n{err_block}    at (file:///repo/.worktrees/bc\n[sortie tronquée]"
        );
        assert_eq!(
            gate_failure_fingerprint(Some(1), false, &run1),
            gate_failure_fingerprint(Some(1), false, &run2)
        );
        assert_ne!(
            gate_failure_fingerprint(Some(1), false, &run1),
            gate_failure_fingerprint(Some(1), false, &progress)
        );
    }

    #[test]
    fn spec398_gate_fingerprint_normalizes_parallel_order_and_sub_ms_units() {
        let a = gate_failure_fingerprint(
            Some(1),
            false,
            "test alpha ... ok (42µs)\ntest beta ... FAILED (800ns) elapsed=0.12\n",
        );
        let b = gate_failure_fingerprint(
            Some(1),
            false,
            "test beta ... FAILED (950ns) elapsed=1.45\ntest alpha ... ok (110µs)\n",
        );
        assert_eq!(a, b);
    }

    #[test]
    fn wake_probe_executes_without_shell_and_computes_stable_digest() {
        use bridget_transport::protocol::{WakeProbeSpec, WakeProbeTrigger};

        let shell_probe = WakeProbeSpec {
            argv: vec!["sh".into(), "-c".into(), "echo ok".into()],
            cwd: None,
            timeout_secs: 5,
            trigger_on: WakeProbeTrigger::Nonzero,
            fallback_after_secs: None,
        };
        assert!(validate_wake_probe(&shell_probe).is_err());

        let ok_probe = WakeProbeSpec {
            argv: vec!["python3".into(), "-c".into(), "print('ok-probe')".into()],
            cwd: None,
            timeout_secs: 10,
            trigger_on: WakeProbeTrigger::Change,
            fallback_after_secs: None,
        };
        let first = execute_wake_probe(&ok_probe);
        let second = execute_wake_probe(&ok_probe);
        assert_eq!(first.exit_code, Some(0));
        assert!(!first.timed_out);
        assert!(first.spawn_error.is_none());
        assert!(first.output_excerpt.contains("ok-probe"));
        assert_eq!(first.digest, second.digest);

        let fail_probe = WakeProbeSpec {
            argv: vec![
                "python3".into(),
                "-c".into(),
                "import sys; print('boom'); sys.exit(2)".into(),
            ],
            cwd: None,
            timeout_secs: 10,
            trigger_on: WakeProbeTrigger::Nonzero,
            fallback_after_secs: None,
        };
        let failed = execute_wake_probe(&fail_probe);
        assert_eq!(failed.exit_code, Some(2));
        assert!(failed.output_excerpt.contains("boom"));
        assert_ne!(failed.digest, first.digest);
    }

    #[test]
    fn incident464_gate_spawn_not_found_explains_missing_executable_and_enriches_path() {
        let (dir, sha) = init_temp_git_repo();
        let res = execute_gate_in_dir(
            dir.path(),
            &sha,
            &["outil-inexistant-bridget-464".into(), "--version".into()],
            10,
        );
        assert!(!res.passed);
        let reason = res
            .unavailable_reason
            .as_deref()
            .expect("unavailable_reason attendu sur binaire absent");
        assert!(reason.starts_with("gate_spawn_failed:"), "{reason}");
        assert!(
            reason.contains("outil-inexistant-bridget-464"),
            "le diagnostic doit nommer l'executable manquant : {reason}"
        );
        assert!(
            reason.contains("introuvable dans le PATH")
                && reason.contains("dossier de travail present"),
            "le diagnostic doit distinguer binaire absent et dossier de travail : {reason}"
        );
        assert!(
            !reason.contains('\u{2014}') && !reason.contains('\u{2013}'),
            "aucun tiret cadratin/demi-cadratin dans le refus : {reason}"
        );

        let sanitized = build_sanitized_gate_path();
        let parts: Vec<&str> = sanitized.split(':').collect();
        assert!(
            parts.iter().all(|p| Path::new(p).is_absolute()),
            "build_sanitized_gate_path ne doit jamais inclure de chemin relatif : {sanitized}"
        );
        assert!(
            parts.contains(&"/usr/bin") && parts.contains(&"/bin"),
            "chemins systeme essentiels requis : {sanitized}"
        );
    }
}

#[cfg(test)]
mod head_tail_excerpt_tests {
    use super::*;

    #[test]
    fn sortie_longue_garde_le_debut_et_les_echecs_de_la_fin() {
        let mut out = String::from("lancement de la suite\n");
        for i in 0..2000 {
            out.push_str(&format!("✔ test réussi numéro {i}\n"));
        }
        out.push_str("✖ calcul des ombres : attendu 3, obtenu 4\n# fail 1\n");
        let (kept, truncated) = drain_bounded(out.as_bytes(), MAX_GATE_OUTPUT_BYTES);
        assert!(truncated && kept.len() <= MAX_GATE_OUTPUT_BYTES + OMITTED_MIDDLE_MARKER.len());
        let text = String::from_utf8(kept).expect("UTF-8 conservé");
        assert!(text.starts_with("lancement de la suite"));
        assert!(text.contains("partie centrale de la sortie omise"));
        assert!(text.contains("✖ calcul des ombres : attendu 3, obtenu 4"));
        assert!(text.trim_end().ends_with("# fail 1"));
        let excerpt = format_bounded_output(text.as_bytes(), b"erreur finale", truncated);
        assert!(excerpt.len() <= MAX_GATE_OUTPUT_BYTES + 64);
        assert!(
            excerpt.contains("erreur finale"),
            "la fin de stderr reste visible"
        );
        // Sortie courte : intacte, sans marqueur.
        let (short, cut) = drain_bounded(&b"ok\n"[..], MAX_GATE_OUTPUT_BYTES);
        assert_eq!((short.as_slice(), cut), (&b"ok\n"[..], false));
    }
}

#[cfg(test)]
mod prepare_gate_tests {
    use super::prepare_gate_script;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn script_de_preparation_retenu_seulement_s_il_est_executable_et_regulier() {
        let dir = std::env::temp_dir().join(format!("prep-gate-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".bridget")).unwrap();
        assert!(prepare_gate_script(&dir).is_none());
        let script = dir.join(".bridget/prepare-gate");
        std::fs::write(&script, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(prepare_gate_script(&dir).is_none(), "non exécutable");
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            prepare_gate_script(&dir).as_deref(),
            Some("./.bridget/prepare-gate")
        );
        std::fs::remove_file(&script).unwrap();
        std::os::unix::fs::symlink("/bin/true", &script).unwrap();
        assert!(prepare_gate_script(&dir).is_none(), "lien refusé");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
