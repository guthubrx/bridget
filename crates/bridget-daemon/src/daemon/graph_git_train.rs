//! Spec 326 (Lot 3) : Fusion Git deterministe a 0 jeton (`git_join`) et
//! train d'integration securise (`on_approve_land`) en worktree detache.
//!
//! Invariants de securite :
//! - Aucune execution via shell (`Command::new("git")`).
//! - Aucune trace IA dans les commits internes (`git config` utilisateur preserve ;
//!   repli neutre en memoire `-c` uniquement si le depot temporaire n'a aucune identite).
//! - Worktrees temporaires auto-nettoyes par garde RAII (`TempWorktreeGuard`).
//! - `on_approve_land` n'ecrit JAMAIS via `update-ref` sur une branche actuellement
//!   extraite dans un checkout : si le checkout principal est sale (`git status --porcelain -z`
//!   non vide), la branche reste intacte et le resultat est parque sur `refs/bridget-landed/<graph_id>`.

use bridget_transport::protocol::GraphLandPolicy;
use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

fn sanitize_ref_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(64));
    for ch in raw.chars().take(64) {
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_') {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() { "step".into() } else { out }
}

pub(crate) fn is_sha40(raw: &str) -> bool {
    raw.len() == 40 && raw.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) fn resolve_git_common_dir(repo_cwd: &Path) -> Result<PathBuf, String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo_cwd)
        .args(["rev-parse", "--path-format=absolute", "--git-common-dir"])
        .output()
        .map_err(|e| {
            format!(
                "git rev-parse impossible dans '{}' : {e}",
                repo_cwd.display()
            )
        })?;
    if out.status.success() {
        let p = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !p.is_empty() {
            return Ok(PathBuf::from(p));
        }
    }
    let fallback = Command::new("git")
        .arg("-C")
        .arg(repo_cwd)
        .args(["rev-parse", "--git-dir"])
        .output()
        .map_err(|e| format!("git rev-parse --git-dir impossible : {e}"))?;
    if !fallback.status.success() {
        return Err(format!(
            "repertoire '{}' n'est pas un depot Git valide",
            repo_cwd.display()
        ));
    }
    let rel = String::from_utf8_lossy(&fallback.stdout).trim().to_string();
    let p = PathBuf::from(&rel);
    Ok(if p.is_absolute() { p } else { repo_cwd.join(p) })
}

fn repo_has_git_identity(repo_cwd: &Path) -> bool {
    let has_name = Command::new("git")
        .arg("-C")
        .arg(repo_cwd)
        .args(["config", "--get", "user.name"])
        .output()
        .is_ok_and(|o| o.status.success() && !String::from_utf8_lossy(&o.stdout).trim().is_empty());
    let has_email = Command::new("git")
        .arg("-C")
        .arg(repo_cwd)
        .args(["config", "--get", "user.email"])
        .output()
        .is_ok_and(|o| o.status.success() && !String::from_utf8_lossy(&o.stdout).trim().is_empty());
    has_name && has_email
}

fn git_cmd_no_hooks(dir: &Path, needs_fallback_identity: bool) -> Command {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(dir).args([
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
    ]);
    if needs_fallback_identity {
        cmd.args(["-c", "user.name=Developer", "-c", "user.email=dev@local"]);
    }
    cmd
}

struct TempWorktreeGuard {
    repo_cwd: PathBuf,
    wt_dir: PathBuf,
}

impl TempWorktreeGuard {
    fn create(
        repo_cwd: &Path,
        parent_dir: &Path,
        prefix: &str,
        commit: &str,
    ) -> Result<Self, String> {
        fs::create_dir_all(parent_dir)
            .map_err(|e| format!("creation dossier temporaire worktree impossible : {e}"))?;
        let wt_dir = parent_dir.join(format!("{prefix}-{}", uuid::Uuid::new_v4().simple()));
        let out = Command::new("git")
            .arg("-C")
            .arg(repo_cwd)
            .args(["worktree", "add", "--detach"])
            .arg(&wt_dir)
            .arg(commit)
            .output()
            .map_err(|e| format!("git worktree add impossible : {e}"))?;
        if !out.status.success() {
            let _ = fs::remove_dir_all(&wt_dir);
            return Err(format!(
                "git worktree add echoue : {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        Ok(Self {
            repo_cwd: repo_cwd.to_path_buf(),
            wt_dir,
        })
    }
}

impl Drop for TempWorktreeGuard {
    fn drop(&mut self) {
        let _ = Command::new("git")
            .arg("-C")
            .arg(&self.repo_cwd)
            .args(["worktree", "remove", "--force"])
            .arg(&self.wt_dir)
            .output();
        let _ = fs::remove_dir_all(&self.wt_dir);
        let _ = Command::new("git")
            .arg("-C")
            .arg(&self.repo_cwd)
            .args(["worktree", "prune"])
            .output();
    }
}

struct AdvisoryFlockGuard {
    file: fs::File,
}

impl AdvisoryFlockGuard {
    fn acquire(lock_path: &Path) -> Result<Self, String> {
        if let Some(parent) = lock_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(lock_path)
            .map_err(|e| {
                format!(
                    "ouverture verrou '{}' impossible : {e}",
                    lock_path.display()
                )
            })?;
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            // SAFETY: `file` est un descripteur ouvert et vivant ; `LOCK_EX | LOCK_NB`
            // ne dereference aucun pointeur et ne bloque jamais indefiniment.
            let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
            if rc == 0 {
                return Ok(Self { file });
            }
            let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            if errno == libc::EINTR {
                continue;
            }
            if Instant::now() >= deadline {
                return Err(format!(
                    "acquisition verrou '{}' expiree apres 3 s (autre integration en cours)",
                    lock_path.display()
                ));
            }
            std::thread::sleep(Duration::from_millis(40));
        }
    }
}

impl Drop for AdvisoryFlockGuard {
    fn drop(&mut self) {
        // SAFETY: `self.file` reste ouvert jusqu'a la fin de `drop` ; la liberation
        // `LOCK_UN` est idempotente sur un descripteur valide.
        unsafe {
            let _ = libc::flock(self.file.as_raw_fd(), libc::LOCK_UN);
        }
    }
}

fn read_unmerged_files_z(wt_dir: &Path) -> Vec<String> {
    let Ok(out) = Command::new("git")
        .arg("-C")
        .arg(wt_dir)
        .args(["diff", "--name-only", "--diff-filter=U", "-z"])
        .output()
    else {
        return Vec::new();
    };
    out.stdout
        .split(|&b| b == 0)
        .filter(|s| !s.is_empty())
        .map(|s| String::from_utf8_lossy(s).into_owned())
        .collect()
}

fn verify_commit_exists_locally(repo_cwd: &Path, sha: &str) -> Result<(), String> {
    if !is_sha40(sha) {
        return Err(format!(
            "git_join_invalid_sha: '{sha}' n'est pas un SHA-1 Git de 40 caracteres"
        ));
    }
    let spec = format!("{sha}^{{commit}}");
    let ok = Command::new("git")
        .arg("-C")
        .arg(repo_cwd)
        .args(["cat-file", "-e", &spec])
        .status()
        .is_ok_and(|s| s.success());
    if !ok {
        return Err(format!(
            "git_join_commit_unreachable_locally: vérifiez le commit {sha} dans le dépôt du coordinateur '{}'. Git ne peut pas le lire. La fusion reste sur le coordinateur même si une machine est imposée à l’agent. Pour une source distante, vérifiez depuis le coordinateur la liaison SSH et l’accès au dépôt source. Conservez les commits sans relancer les étapes réussies.",
            repo_cwd.display()
        ));
    }
    Ok(())
}

/// Source d'un commit amont produit par un worker : (sha, machine, dépôt sur ce worker).
pub(crate) type RemoteCommitSource = (String, String, String);

const REMOTE_COMMIT_FETCH_TIMEOUT: Duration = Duration::from_secs(180);

fn valid_machine_alias(machine: &str) -> bool {
    !machine.is_empty()
        && !machine.starts_with('-')
        && machine
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Rapatrie avant jonction les commits amont produits par un worker et absents du dépôt
/// local : `git fetch` par SSH (alias = identifiant de machine, comme les sondes de quota),
/// ou par chemin local pour le worker du maître. Sans effet sur HEAD, branches ni index.
/// Retourne les échecs constatés, pour expliquer un refus éventuel de la jonction.
pub(crate) fn fetch_missing_remote_commits(
    repo_cwd: &Path,
    local_machine: &str,
    sources: &[RemoteCommitSource],
) -> Vec<String> {
    let mut failures = Vec::new();
    for (sha, machine, remote_repo) in sources {
        if !is_sha40(sha) || verify_commit_exists_locally(repo_cwd, sha).is_ok() {
            continue;
        }
        if !valid_machine_alias(machine)
            || !remote_repo.starts_with('/')
            || remote_repo.contains(['\n', '\0'])
        {
            failures.push(format!("{sha} sur {machine} : source invalide"));
            continue;
        }
        let url = if machine == local_machine {
            remote_repo.clone()
        } else {
            format!("{machine}:{remote_repo}")
        };
        let child = Command::new("git")
            .arg("-C")
            .arg(repo_cwd)
            .args([
                "-c",
                "protocol.version=2",
                "fetch",
                "--quiet",
                "--no-tags",
                "--no-write-fetch-head",
                "--no-recurse-submodules",
                // Le commit d'une mission n'est pas toujours la pointe de sa branche :
                // sans cette option, Git refuse « unadvertised object » (code 1).
                "--upload-pack",
                "git -c uploadpack.allowReachableSHA1InWant=true upload-pack",
                "--",
                &url,
                sha,
            ])
            .env(
                "GIT_SSH_COMMAND",
                "ssh -o BatchMode=yes -o ConnectTimeout=12 -o StrictHostKeyChecking=accept-new",
            )
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn();
        let mut child = match child {
            Ok(child) => child,
            Err(e) => {
                failures.push(format!("{sha} sur {machine} : git fetch impossible ({e})"));
                continue;
            }
        };
        let deadline = Instant::now() + REMOTE_COMMIT_FETCH_TIMEOUT;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Some(status),
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(200));
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
            }
        };
        match status {
            Some(status) if status.success() => {}
            Some(status) => {
                let mut detail = String::new();
                if let Some(mut stderr) = child.stderr.take() {
                    use std::io::Read;
                    let _ = stderr.read_to_string(&mut detail);
                }
                let first = detail
                    .lines()
                    .find(|l| !l.trim().is_empty())
                    .unwrap_or("")
                    .trim();
                let first: String = first.chars().take(200).collect();
                failures.push(format!(
                    "{sha} sur {machine} : git fetch a échoué ({status}) {first}"
                ));
            }
            None => failures.push(format!(
                "{sha} sur {machine} : git fetch interrompu après {} s",
                REMOTE_COMMIT_FETCH_TIMEOUT.as_secs()
            )),
        }
    }
    failures
}

/// Dossier Git réellement présent sur le maître pour la jonction. Le `cwd` d'une
/// mission lancée sur un worker (ex. `.../repository/.worktrees/<id>` sur ksstore)
/// n'existe pas ici : remonter au premier ancêtre qui est un dépôt Git, le même
/// projet que le maître possède (incident inc-20261210-43ee137c).
pub(crate) fn resolve_join_repo(repo_cwd: &Path) -> PathBuf {
    if repo_cwd.join(".git").exists() || repo_cwd.join("HEAD").is_file() {
        return repo_cwd.to_path_buf();
    }
    repo_cwd
        .ancestors()
        .skip(1)
        .find(|dir| dir.join(".git").exists())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| repo_cwd.to_path_buf())
}

/// Fusionne de maniere deterministe (0 jeton LLM) une liste ordonnee de commits amont
/// dans un worktree detache temporaire, ancre le resultat sous `refs/bridget-joins/<gid>/<sid>`
/// et retourne le SHA-1 de 40 caracteres produit.
pub(crate) fn execute_git_join(
    repo_cwd: &Path,
    graph_id: &str,
    step_id: &str,
    upstream_commits: &[String],
) -> Result<String, String> {
    let mut deduped: Vec<String> = Vec::new();
    for raw in upstream_commits {
        let sha = raw.trim();
        if sha.is_empty() {
            continue;
        }
        verify_commit_exists_locally(repo_cwd, sha)?;
        if !deduped.iter().any(|existing| existing == sha) {
            deduped.push(sha.to_string());
        }
    }
    if deduped.is_empty() {
        return Err(format!(
            "git_join_empty_inputs: aucun commit amont atteste disponible pour l'etape '{step_id}'."
        ));
    }

    let safe_gid = sanitize_ref_component(graph_id);
    let safe_sid = sanitize_ref_component(step_id);
    let anchor_ref = format!("refs/bridget-joins/{safe_gid}/{safe_sid}");

    if deduped.len() == 1 {
        let only = deduped.remove(0);
        let _ = Command::new("git")
            .arg("-C")
            .arg(repo_cwd)
            .args(["update-ref", &anchor_ref, &only])
            .output();
        return Ok(only);
    }

    let common_dir = resolve_git_common_dir(repo_cwd)?;
    let needs_fallback_id = !repo_has_git_identity(repo_cwd);
    let guard = TempWorktreeGuard::create(
        repo_cwd,
        &common_dir.join("bridget-git-join"),
        &format!("{safe_gid}-{safe_sid}"),
        &deduped[0],
    )?;

    for sha in &deduped[1..] {
        let is_anc = Command::new("git")
            .arg("-C")
            .arg(&guard.wt_dir)
            .args(["merge-base", "--is-ancestor", sha, "HEAD"])
            .status()
            .is_ok_and(|s| s.success());
        if is_anc {
            continue;
        }
        let msg = format!("chore(merge): Assemble parallel branch {}", &sha[..8]);
        let out = git_cmd_no_hooks(&guard.wt_dir, needs_fallback_id)
            .args(["merge", "--no-edit", "-m", &msg, sha])
            .output()
            .map_err(|e| format!("git merge impossible : {e}"))?;
        if !out.status.success() {
            let conflicts = read_unmerged_files_z(&guard.wt_dir);
            let _ = Command::new("git")
                .arg("-C")
                .arg(&guard.wt_dir)
                .args(["merge", "--abort"])
                .output();
            let detail = if conflicts.is_empty() {
                String::from_utf8_lossy(&out.stderr).trim().to_string()
            } else {
                conflicts.join(", ")
            };
            return Err(format!(
                "git_join_conflict: conflit Git lors de la fusion vers '{step_id}' sur : [{detail}]"
            ));
        }
    }

    let head_out = Command::new("git")
        .arg("-C")
        .arg(&guard.wt_dir)
        .args(["rev-parse", "HEAD"])
        .output()
        .map_err(|e| format!("git rev-parse HEAD impossible apres git_join : {e}"))?;
    let joined = String::from_utf8_lossy(&head_out.stdout).trim().to_string();
    if !is_sha40(&joined) {
        return Err("git_join_head_invalid: SHA-1 final illisible".into());
    }
    let _ = Command::new("git")
        .arg("-C")
        .arg(repo_cwd)
        .args(["update-ref", &anchor_ref, &joined])
        .output();
    Ok(joined)
}

/// Execute une porte deterministe `convergence.gate` (avec capture complete `output_excerpt`)
/// dans un worktree detache temporaire sur le commit fusionne `expected_commit` d'une etape
/// `git_join_only` (0 jeton producteur initial).
pub(crate) fn execute_gate_on_joined_commit(
    repo_cwd: &Path,
    graph_id: &str,
    step_id: &str,
    expected_commit: &str,
    argv: &[String],
    timeout_secs: u64,
) -> crate::deterministic_gate::GateExecOutput {
    if let Err(err) = verify_commit_exists_locally(repo_cwd, expected_commit) {
        return crate::deterministic_gate::GateExecOutput {
            passed: false,
            exit_code: None,
            timed_out: false,
            duration_ms: 0,
            output_excerpt: String::new(),
            unavailable_reason: Some(err),
        };
    }
    let common_dir = match resolve_git_common_dir(repo_cwd) {
        Ok(dir) => dir,
        Err(err) => {
            return crate::deterministic_gate::GateExecOutput {
                passed: false,
                exit_code: None,
                timed_out: false,
                duration_ms: 0,
                output_excerpt: String::new(),
                unavailable_reason: Some(format!("git_join_gate_repo_invalid:{err}")),
            };
        }
    };
    let safe_gid = sanitize_ref_component(graph_id);
    let safe_sid = sanitize_ref_component(step_id);
    let guard = match TempWorktreeGuard::create(
        repo_cwd,
        &common_dir.join("bridget-git-join-gate"),
        &format!("{safe_gid}-{safe_sid}-gate"),
        expected_commit,
    ) {
        Ok(g) => g,
        Err(err) => {
            return crate::deterministic_gate::GateExecOutput {
                passed: false,
                exit_code: None,
                timed_out: false,
                duration_ms: 0,
                output_excerpt: String::new(),
                unavailable_reason: Some(format!("git_join_gate_worktree_failed:{err}")),
            };
        }
    };
    crate::deterministic_gate::execute_gate_in_dir(
        &guard.wt_dir,
        expected_commit,
        argv,
        timeout_secs,
    )
}

/// Collecte bornee en memoire (`max_bytes`) et en duree (`timeout_secs`) de `git diff`
/// entre deux commits immuables dans `repo_cwd` sans jamais accumuler un diff geant en RAM
/// ni bloquer indefiniment si un sous-processus Git se fige.
pub(crate) fn bounded_git_diff_on_repo(
    repo_cwd: &Path,
    range: &str,
    stat_only: bool,
    max_bytes: usize,
    timeout_secs: u64,
) -> Option<String> {
    use std::io::Read;
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(repo_cwd).arg("diff");
    if stat_only {
        cmd.arg("--stat");
    } else {
        cmd.arg("--unified=3");
    }
    cmd.args(["--no-color", "--no-ext-diff", "--no-textconv", range])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = cmd.spawn().ok()?;
    let stdout = child.stdout.take()?;
    let cap = max_bytes.clamp(512, 32_768);
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::with_capacity(cap.min(8192));
        let _ = stdout.take(cap as u64).read_to_end(&mut buf);
        buf
    });
    let deadline = Instant::now() + Duration::from_secs(timeout_secs.clamp(2, 60));
    let finished_ok;
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            finished_ok = status.success();
            break;
        }
        if reader.is_finished() || Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            finished_ok = reader.is_finished();
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let bytes = reader.join().ok()?;
    if !finished_ok && bytes.is_empty() {
        return None;
    }
    let txt = String::from_utf8_lossy(&bytes).trim().to_string();
    (!txt.is_empty()).then_some(txt)
}

fn find_checked_out_worktree_for_branch(repo_cwd: &Path, branch: &str) -> Option<PathBuf> {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo_cwd)
        .args(["worktree", "list", "--porcelain"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let target_ref = format!("refs/heads/{branch}");
    let text = String::from_utf8_lossy(&out.stdout);
    let mut current_wt: Option<PathBuf> = None;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("worktree ") {
            current_wt = Some(PathBuf::from(rest.trim()));
        } else if let Some(bref) = line.strip_prefix("branch ") {
            if bref.trim() == target_ref {
                return current_wt;
            }
        } else if line.trim().is_empty() {
            current_wt = None;
        }
    }
    None
}

fn run_bounded_argv_gate(wt_dir: &Path, argv: &[String], timeout_secs: u64) -> Result<(), String> {
    if argv.is_empty() {
        return Ok(());
    }
    let prog = argv[0].trim();
    if prog.is_empty()
        || prog.starts_with('.')
        || (prog.contains('/') && !Path::new(prog).is_absolute())
    {
        return Err(format!(
            "executable gate '{prog}' refuse : utilisez une commande du PATH systeme ou un chemin absolu hors relatif worktree"
        ));
    }
    let mut cmd = Command::new(prog);
    cmd.args(&argv[1..])
        .current_dir(wt_dir)
        .stdin(Stdio::null())
        // Rediriger stdout/stderr vers /dev/null pour eviter tout blocage sur tampon OS 64 Kio
        // lorsqu'une suite de tests verbeuse (ex. cargo test) produit plusieurs megaoctets.
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd.env_clear();
    for key in [
        "HOME",
        "TMPDIR",
        "USER",
        "CARGO_HOME",
        "RUSTUP_HOME",
        "LANG",
        "LC_ALL",
    ] {
        if let Ok(val) = std::env::var(key) {
            cmd.env(key, val);
        }
    }
    cmd.env(
        "PATH",
        crate::deterministic_gate::build_sanitized_gate_path(),
    );
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            format!(
                "lancement gate '{prog}' impossible : executable introuvable dans le PATH de cette machine ({e})"
            )
        } else {
            format!("lancement gate '{prog}' impossible : {e}")
        }
    })?;
    let deadline = Instant::now() + Duration::from_secs(timeout_secs.clamp(5, 600));
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if status.success() {
                    return Ok(());
                }
                return Err(format!("code de sortie {:?}", status.code()));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("delai depasse ({timeout_secs} s)"));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => return Err(format!("attente gate impossible : {e}")),
        }
    }
}

/// Execute le train d'integration Git (`on_approve_land`) sous verrou `bridget-land.lock`
/// dans un worktree detache, sans jamais toucher ni desynchroniser un checkout utilisateur sale.
pub(crate) fn execute_on_approve_land(
    repo_cwd: &Path,
    graph_id: &str,
    policy: &GraphLandPolicy,
    origin_base: Option<&str>,
    final_commits: &[String],
    gate_argv: Option<&[String]>,
    gate_timeout_secs: u64,
    now: i64,
) -> Value {
    let target_branch = {
        let t = policy.target_branch.trim();
        if t.is_empty() { "main" } else { t }
    };
    if target_branch.contains("..")
        || target_branch.starts_with('-')
        || target_branch.chars().any(char::is_control)
    {
        return json!({
            "status": "refused_invalid_branch",
            "target_branch": target_branch,
            "recorded_at": now,
        });
    }

    let valid_commits: Vec<String> = final_commits
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| is_sha40(s))
        .collect();
    if valid_commits.is_empty() {
        return json!({
            "status": "skipped_no_commits",
            "target_branch": target_branch,
            "recorded_at": now,
        });
    }

    let common_dir = match resolve_git_common_dir(repo_cwd) {
        Ok(d) => d,
        Err(e) => {
            return json!({
                "status": "failed_git_dir",
                "target_branch": target_branch,
                "reason": e,
                "recorded_at": now,
            });
        }
    };
    let _lock = match AdvisoryFlockGuard::acquire(&common_dir.join("bridget-land.lock")) {
        Ok(g) => g,
        Err(e) => {
            return json!({
                "status": "failed_lock",
                "target_branch": target_branch,
                "reason": e,
                "recorded_at": now,
            });
        }
    };

    for sha in &valid_commits {
        if let Err(e) = verify_commit_exists_locally(repo_cwd, sha) {
            return json!({
                "status": "skipped_unreachable_commit",
                "target_branch": target_branch,
                "reason": e,
                "recorded_at": now,
            });
        }
    }

    let branch_ref = format!("refs/heads/{target_branch}");
    let head_out = match Command::new("git")
        .arg("-C")
        .arg(repo_cwd)
        .args(["rev-parse", "--verify", &branch_ref])
        .output()
    {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).trim().to_string(),
        _ => {
            return json!({
                "status": "failed_target_branch_missing",
                "target_branch": target_branch,
                "recorded_at": now,
            });
        }
    };

    let safe_gid = sanitize_ref_component(graph_id);
    let landed_ref = format!("refs/bridget-landed/{safe_gid}");
    let needs_fallback_id = !repo_has_git_identity(repo_cwd);
    let guard = match TempWorktreeGuard::create(
        repo_cwd,
        &common_dir.join("bridget-land-wt"),
        &format!("land-{safe_gid}"),
        &head_out,
    ) {
        Ok(g) => g,
        Err(e) => {
            return json!({
                "status": "failed_temp_worktree",
                "target_branch": target_branch,
                "reason": e,
                "recorded_at": now,
            });
        }
    };

    for sha in &valid_commits {
        let already_in = Command::new("git")
            .arg("-C")
            .arg(&guard.wt_dir)
            .args(["merge-base", "--is-ancestor", sha, "HEAD"])
            .status()
            .is_ok_and(|s| s.success());
        if already_in {
            continue;
        }
        let can_ff = Command::new("git")
            .arg("-C")
            .arg(&guard.wt_dir)
            .args(["merge-base", "--is-ancestor", "HEAD", sha])
            .status()
            .is_ok_and(|s| s.success());
        if can_ff {
            let detach_out = Command::new("git")
                .arg("-C")
                .arg(&guard.wt_dir)
                .args(["checkout", "--detach", sha])
                .output();
            match detach_out {
                Ok(o) if o.status.success() => continue,
                Ok(o) => {
                    return json!({
                        "status": "failed_ff_detach",
                        "target_branch": target_branch,
                        "commit": sha,
                        "reason": String::from_utf8_lossy(&o.stderr).trim(),
                        "recorded_at": now,
                    });
                }
                Err(e) => {
                    return json!({
                        "status": "failed_ff_detach",
                        "target_branch": target_branch,
                        "commit": sha,
                        "reason": e.to_string(),
                        "recorded_at": now,
                    });
                }
            }
        }
        let msg = format!("chore(land): Integrate approved branch {}", &sha[..8]);
        let m_out = git_cmd_no_hooks(&guard.wt_dir, needs_fallback_id)
            .args(["merge", "--no-edit", "-m", &msg, sha])
            .output();
        match m_out {
            Ok(o) if o.status.success() => {}
            _ => {
                let conflicts = read_unmerged_files_z(&guard.wt_dir);
                let _ = Command::new("git")
                    .arg("-C")
                    .arg(&guard.wt_dir)
                    .args(["merge", "--abort"])
                    .output();
                if let Some(last_sha) = valid_commits.last() {
                    let _ = Command::new("git")
                        .arg("-C")
                        .arg(repo_cwd)
                        .args(["update-ref", &landed_ref, last_sha])
                        .output();
                }
                return json!({
                    "status": "conflict_parked_on_ref",
                    "target_branch": target_branch,
                    "landed_ref": landed_ref,
                    "conflicts": conflicts,
                    "recorded_at": now,
                });
            }
        }
    }

    let landed_sha = Command::new("git")
        .arg("-C")
        .arg(&guard.wt_dir)
        .args(["rev-parse", "HEAD"])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    if !is_sha40(&landed_sha) {
        return json!({
            "status": "failed_landed_head",
            "target_branch": target_branch,
            "recorded_at": now,
        });
    }

    let _ = Command::new("git")
        .arg("-C")
        .arg(repo_cwd)
        .args(["update-ref", &landed_ref, &landed_sha])
        .output();

    let target_moved = origin_base.is_some_and(|b| is_sha40(b) && b != head_out);
    if policy.run_gate_on_batch
        && target_moved
        && let Some(argv) = gate_argv.filter(|a| !a.is_empty())
        && let Err(reason) = run_bounded_argv_gate(&guard.wt_dir, argv, gate_timeout_secs)
    {
        return json!({
            "status": "gate_failed_parked_on_ref",
            "target_branch": target_branch,
            "landed_ref": landed_ref,
            "commit": landed_sha,
            "reason": reason,
            "recorded_at": now,
        });
    }

    // Verifier si un checkout existant tient actuellement `refs/heads/<target_branch>` :
    // - s'il est sale (`status --porcelain -z` non vide) -> NE JAMAIS avancer la branche sous ses pieds !
    // - s'il est strictement propre -> avancer proprement par `merge --ff-only`.
    if let Some(checkout_dir) = find_checked_out_worktree_for_branch(repo_cwd, target_branch) {
        let status_out = Command::new("git")
            .arg("-C")
            .arg(&checkout_dir)
            .args(["status", "--porcelain", "-z"])
            .output();
        let is_clean = status_out
            .as_ref()
            .is_ok_and(|o| o.status.success() && o.stdout.is_empty());
        if !is_clean {
            return json!({
                "status": "parked_dirty_checkout_preserved",
                "target_branch": target_branch,
                "landed_ref": landed_ref,
                "commit": landed_sha,
                "checkout_path": checkout_dir.to_string_lossy(),
                "recorded_at": now,
            });
        }
        let ff_ok = Command::new("git")
            .arg("-C")
            .arg(&checkout_dir)
            .args(["merge", "--ff-only", &landed_sha])
            .status()
            .is_ok_and(|s| s.success());
        return if ff_ok {
            json!({
                "status": "landed_ff_clean_checkout",
                "target_branch": target_branch,
                "landed_ref": landed_ref,
                "commit": landed_sha,
                "recorded_at": now,
            })
        } else {
            json!({
                "status": "parked_ff_refused",
                "target_branch": target_branch,
                "landed_ref": landed_ref,
                "commit": landed_sha,
                "recorded_at": now,
            })
        };
    }

    let cas_ok = Command::new("git")
        .arg("-C")
        .arg(repo_cwd)
        .args(["update-ref", &branch_ref, &landed_sha, &head_out])
        .status()
        .is_ok_and(|s| s.success());
    json!({
        "status": if cas_ok { "landed_cas_unchecked_branch" } else { "parked_cas_race" },
        "target_branch": target_branch,
        "landed_ref": landed_ref,
        "commit": landed_sha,
        "recorded_at": now,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn init_temp_repo(label: &str) -> (PathBuf, String) {
        let dir = std::env::temp_dir().join(format!(
            "bridget-git-train-326-{label}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        assert!(
            Command::new("git")
                .arg("-C")
                .arg(&dir)
                .args(["init", "-b", "main"])
                .status()
                .unwrap()
                .success()
        );
        assert!(
            Command::new("git")
                .arg("-C")
                .arg(&dir)
                .args(["config", "user.name", "Test Owner"])
                .status()
                .unwrap()
                .success()
        );
        assert!(
            Command::new("git")
                .arg("-C")
                .arg(&dir)
                .args(["config", "user.email", "owner@example.test"])
                .status()
                .unwrap()
                .success()
        );
        fs::write(dir.join("README.md"), "# Base\n").unwrap();
        assert!(
            Command::new("git")
                .arg("-C")
                .arg(&dir)
                .args(["add", "README.md"])
                .status()
                .unwrap()
                .success()
        );
        assert!(
            Command::new("git")
                .arg("-C")
                .arg(&dir)
                .args(["commit", "-m", "chore(init): Base repository"])
                .status()
                .unwrap()
                .success()
        );
        let sha = String::from_utf8_lossy(
            &Command::new("git")
                .arg("-C")
                .arg(&dir)
                .args(["rev-parse", "HEAD"])
                .output()
                .unwrap()
                .stdout,
        )
        .trim()
        .to_string();
        (dir, sha)
    }

    #[test]
    fn inc43ee137c_jonction_remonte_au_depot_present_sur_le_maitre() {
        let (repo, _) = init_temp_repo("join-parent");
        // Dossier d'une mission tournant sur un worker : absent du maître.
        let absent = repo.join(".worktrees").join("4e10840e");
        assert_eq!(resolve_join_repo(&absent), repo);
        assert_eq!(resolve_join_repo(&repo), repo);
        let _ = fs::remove_dir_all(&repo);
    }

    #[test]
    fn inc29fe07f1_commit_produit_ailleurs_est_rapatrie_avant_jonction() {
        // Dépôt « worker » avec un commit absent du dépôt local (map distant).
        let (worker, _) = init_temp_repo("worker-src");
        let (local, _) = init_temp_repo("master-dst");
        fs::write(worker.join("item.txt"), "élément\n").unwrap();
        for args in [
            vec!["add", "item.txt"],
            vec!["commit", "-m", "feat(map): item"],
        ] {
            assert!(
                Command::new("git")
                    .arg("-C")
                    .arg(&worker)
                    .args(&args)
                    .status()
                    .unwrap()
                    .success()
            );
        }
        let sha = String::from_utf8_lossy(
            &Command::new("git")
                .arg("-C")
                .arg(&worker)
                .args(["rev-parse", "HEAD"])
                .output()
                .unwrap()
                .stdout,
        )
        .trim()
        .to_string();
        // Le commit cesse d'être la pointe de sa branche (cas d'une mission ksstore) :
        // il reste atteignable mais n'est plus annoncé par le serveur Git.
        fs::write(worker.join("suite.txt"), "suite\n").unwrap();
        for args in [
            vec!["add", "suite.txt"],
            vec!["commit", "-m", "feat(map): suite"],
        ] {
            assert!(
                Command::new("git")
                    .arg("-C")
                    .arg(&worker)
                    .args(&args)
                    .status()
                    .unwrap()
                    .success()
            );
        }
        let refusal = verify_commit_exists_locally(&local, &sha).unwrap_err();
        assert!(refusal.starts_with("git_join_commit_unreachable_locally:"));
        assert!(refusal.contains(&sha));
        assert!(refusal.contains("coordinateur"));
        assert!(refusal.contains("SSH"));
        let sources = vec![(
            sha.clone(),
            "maitre".to_string(),
            worker.display().to_string(),
        )];
        // Machine source = maître : récupération par chemin local, sans SSH.
        assert!(fetch_missing_remote_commits(&local, "maitre", &sources).is_empty());
        assert!(verify_commit_exists_locally(&local, &sha).is_ok());
        // Déjà présent : aucun nouvel essai ; alias invalide : échec explicite, jamais d'option.
        assert!(fetch_missing_remote_commits(&local, "maitre", &sources).is_empty());
        let bad = vec![(
            "a".repeat(40),
            "-oProxyCommand=x".to_string(),
            "/tmp".to_string(),
        )];
        assert_eq!(
            fetch_missing_remote_commits(&local, "maitre", &bad).len(),
            1
        );
        let _ = fs::remove_dir_all(&worker);
        let _ = fs::remove_dir_all(&local);
    }

    fn make_branch_commit(
        repo: &Path,
        base: &str,
        branch: &str,
        rel_file: &str,
        content: &str,
    ) -> String {
        let wt = repo
            .parent()
            .unwrap()
            .join(format!("wt-{branch}-{}", uuid::Uuid::new_v4().simple()));
        assert!(
            Command::new("git")
                .arg("-C")
                .arg(repo)
                .args(["worktree", "add", "-b", branch])
                .arg(&wt)
                .arg(base)
                .status()
                .unwrap()
                .success()
        );
        if let Some(p) = wt.join(rel_file).parent() {
            fs::create_dir_all(p).unwrap();
        }
        fs::write(wt.join(rel_file), content).unwrap();
        assert!(
            Command::new("git")
                .arg("-C")
                .arg(&wt)
                .args(["add", rel_file])
                .status()
                .unwrap()
                .success()
        );
        assert!(
            Command::new("git")
                .arg("-C")
                .arg(&wt)
                .args(["commit", "-m", &format!("feat({branch}): Add {rel_file}")])
                .status()
                .unwrap()
                .success()
        );
        let sha = String::from_utf8_lossy(
            &Command::new("git")
                .arg("-C")
                .arg(&wt)
                .args(["rev-parse", "HEAD"])
                .output()
                .unwrap()
                .stdout,
        )
        .trim()
        .to_string();
        let _ = Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(["worktree", "remove", "--force"])
            .arg(&wt)
            .output();
        let _ = fs::remove_dir_all(&wt);
        sha
    }

    #[test]
    fn spec326_git_join_merges_disjoint_branches_and_aborts_cleanly_on_conflict() {
        let (repo, base) = init_temp_repo("join");
        let sha_a = make_branch_commit(
            &repo,
            &base,
            "feat-a",
            "src/a.rs",
            "pub fn a() -> i32 { 1 }\n",
        );
        let sha_b = make_branch_commit(
            &repo,
            &base,
            "feat-b",
            "src/b.rs",
            "pub fn b() -> i32 { 2 }\n",
        );

        // 1. Fusion deterministe de 2 branches paralleles disjointes a 0 jeton.
        let joined =
            execute_git_join(&repo, "graph-test", "join_ab", &[sha_a.clone(), sha_b]).unwrap();
        assert!(is_sha40(&joined));
        let tree_files = String::from_utf8_lossy(
            &Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(["ls-tree", "-r", "--name-only", &joined])
                .output()
                .unwrap()
                .stdout,
        )
        .into_owned();
        assert!(tree_files.contains("src/a.rs"));
        assert!(tree_files.contains("src/b.rs"));

        // 2. Conflit sur le meme fichier -> avortement propre + liste exacte du fichier en conflit.
        let sha_c = make_branch_commit(
            &repo,
            &base,
            "feat-c",
            "src/a.rs",
            "pub fn a() -> i32 { 999 }\n",
        );
        let err =
            execute_git_join(&repo, "graph-test", "join_conflict", &[sha_a, sha_c]).unwrap_err();
        assert!(err.starts_with("git_join_conflict:"), "{err}");
        assert!(err.contains("src/a.rs"), "{err}");

        let _ = fs::remove_dir_all(&repo);
    }

    #[test]
    fn spec326_on_approve_land_advances_clean_main_and_preserves_dirty_main_checkout() {
        let (repo, base) = init_temp_repo("land");
        let sha_ok = make_branch_commit(
            &repo,
            &base,
            "lot-1",
            "src/lot1.rs",
            "pub const LOT1: bool = true;\n",
        );
        let policy = GraphLandPolicy {
            enabled: true,
            target_branch: "main".into(),
            run_gate_on_batch: true,
        };

        // 1. Checkout `main` sale (fichier non committe de l'utilisateur) -> NE TOUCHE PAS `main` !
        fs::write(repo.join("WIP_USER_NOTE.txt"), "brouillon en cours\n").unwrap();
        let rec_dirty = execute_on_approve_land(
            &repo,
            "graph-dirty-check",
            &policy,
            Some(&base),
            std::slice::from_ref(&sha_ok),
            None,
            60,
            1_700_000_000,
        );
        assert_eq!(rec_dirty["status"], "parked_dirty_checkout_preserved");
        let main_head_still = String::from_utf8_lossy(
            &Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(["rev-parse", "refs/heads/main"])
                .output()
                .unwrap()
                .stdout,
        )
        .trim()
        .to_string();
        assert_eq!(
            main_head_still, base,
            "main sale ne doit jamais avancer sous les pieds de l'utilisateur"
        );
        assert!(repo.join("WIP_USER_NOTE.txt").exists());
        assert!(!repo.join("src/lot1.rs").exists());

        // 2. Une fois le checkout `main` propre -> fast-forward propre sur `main` !
        fs::remove_file(repo.join("WIP_USER_NOTE.txt")).unwrap();
        let rec_clean = execute_on_approve_land(
            &repo,
            "graph-clean-check",
            &policy,
            Some(&base),
            std::slice::from_ref(&sha_ok),
            None,
            60,
            1_700_000_010,
        );
        assert_eq!(rec_clean["status"], "landed_ff_clean_checkout");
        assert!(repo.join("src/lot1.rs").exists());

        let _ = fs::remove_dir_all(&repo);
    }

    #[test]
    fn spec326_land_gate_handles_1mib_stdout_and_rejects_relative_argv0() {
        let dir =
            std::env::temp_dir().join(format!("bridget-land-gate-h3-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        // 1. Chemin relatif `./script.sh` dans le worktree -> refuse immediatement (M12).
        let rel_err = run_bounded_argv_gate(&dir, &["./script.sh".into()], 10).unwrap_err();
        assert!(rel_err.contains("refuse"), "{rel_err}");

        // 2. Gate produisant 1 Mio sur stdout -> zero blocage de pipe OS 64 Kio (H3).
        let big_argv = vec![
            "head".to_string(),
            "-c".to_string(),
            "1048576".to_string(),
            "/dev/zero".to_string(),
        ];
        run_bounded_argv_gate(&dir, &big_argv, 15).expect("1 Mio stdout ne doit jamais bloquer");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec326_lot6_git_join_dedupes_non_adjacent_map_commits_and_runs_joined_gate() {
        let (repo, base) = init_temp_repo("lot6-map-join");
        let sha_slot0 = make_branch_commit(
            &repo,
            &base,
            "map-slot-0",
            "src/item0.rs",
            "pub const ITEM0: i32 = 10;\n",
        );
        let sha_slot1 = make_branch_commit(
            &repo,
            &base,
            "map-slot-1",
            "src/item1.rs",
            "pub const ITEM1: i32 = 20;\n",
        );
        // Ordre non adjacent typique d'un map a 2 slots reutilises : [slot0, slot1, slot0, slot1].
        let joined = execute_git_join(
            &repo,
            "graph-map-join",
            "join_map",
            &[sha_slot0.clone(), sha_slot1.clone(), sha_slot0, sha_slot1],
        )
        .expect("git_join sur commits map non adjacents doit reussir");
        assert!(is_sha40(&joined));

        // Porte deterministe sur le commit fusionne (0 jeton producteur) : succes puis echec avec extrait.
        let gate_ok = execute_gate_on_joined_commit(
            &repo,
            "graph-map-join",
            "join_map",
            &joined,
            &[
                "git".into(),
                "ls-files".into(),
                "--error-unmatch".into(),
                "src/item0.rs".into(),
                "src/item1.rs".into(),
            ],
            15,
        );
        assert!(gate_ok.passed, "gate_ok attendue : {gate_ok:?}");
        assert!(gate_ok.unavailable_reason.is_none());

        let gate_fail = execute_gate_on_joined_commit(
            &repo,
            "graph-map-join",
            "join_map",
            &joined,
            &[
                "git".into(),
                "ls-files".into(),
                "--error-unmatch".into(),
                "src/missing.rs".into(),
            ],
            15,
        );
        assert!(!gate_fail.passed);
        assert!(gate_fail.unavailable_reason.is_none());
        assert!(
            gate_fail.output_excerpt.contains("missing.rs"),
            "{gate_fail:?}"
        );

        let range = format!("{base}..{joined}");
        let stat = bounded_git_diff_on_repo(&repo, &range, true, 4096, 10)
            .expect("diff --stat borne attendu");
        assert!(
            stat.contains("item0.rs") && stat.contains("item1.rs"),
            "{stat}"
        );
        let patch = bounded_git_diff_on_repo(&repo, &range, false, 512, 10)
            .expect("diff patch borne attendu");
        assert!(patch.len() <= 512, "patch len={}", patch.len());

        let _ = fs::remove_dir_all(&repo);
    }
}
