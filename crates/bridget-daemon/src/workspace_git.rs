//! Git natif154 : un exécuteur borné, aucune suppression ni commande réseau.
use crate::delegation::{WorkspaceCommit, WorkspaceRecord, WorkspaceState, WorkspaceStrategy};
use bridget_core::is_disallowed_control;
use bridget_transport::poison::RecoverPoison;
use std::fs;
use std::io::{self, Read};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(test)]
#[path = "workspace_git_tests.rs"]
mod tests;

#[path = "workspace_commit_view.rs"]
mod commit_view;
#[path = "workspace_compact.rs"]
mod compact;
#[path = "workspace_salvage.rs"]
mod salvage;
pub(crate) use salvage::{save_salvage, valid_reference};
#[path = "workspace_repair_git.rs"]
mod repair;
/// Parcours de vue négocié : lecteur durable et créateur discovery.
/// Toute livraison exige la qualification du chemin complet et du retour.
pub(crate) const COMMIT_VIEW_LAUNCH_ENABLED: bool = true;

pub(crate) use commit_view::{
    BRIEF_REFS_DIR, MAX_BRIEF_REF_FILE_BYTES, MAX_BRIEF_REF_FILES, MAX_BRIEF_REF_TOTAL_BYTES,
    MAX_VIEW_RESERVATION_BYTES,
};
pub(crate) use commit_view::{
    ExportFailure, JobPoll, ViewBinding, ViewIntent, ViewJob, ViewJobRequest, ViewPlan, ViewProofs,
    run_commit_view_export, run_commit_view_materialize, run_commit_view_plan, view_export_failure,
};

pub(crate) use repair::{
    RepairAnchor, apply_repair_git, inspect_repair, report_repair, report_repaired_workspace,
};

pub(crate) const READ_TIMEOUT: Duration = Duration::from_secs(10);
// Un arbre accepté jusqu'à 64 Mio n'est pas une lecture de configuration.
// L'appelant conserve un délai explicite, sans prolonger les contrôles courts.
pub(crate) const INVENTORY_TIMEOUT: Duration = Duration::from_secs(60);
thread_local! {
    static GIT_TASK234: std::cell::RefCell<Option<uuid::Uuid>> = const { std::cell::RefCell::new(None) };
}
struct GitTask234(Option<uuid::Uuid>);
impl GitTask234 {
    fn enter(task: uuid::Uuid) -> Self {
        Self(GIT_TASK234.with(|value| value.replace(Some(task))))
    }
}
impl Drop for GitTask234 {
    fn drop(&mut self) {
        GIT_TASK234.with(|value| {
            value.replace(self.0);
        });
    }
}
const CREATE_TIMEOUT: Duration = Duration::from_secs(20);
// Même plafond que T3 (WORKTREE_ADD_TIMEOUT_MS) : l'extraction d'un gros dépôt
// dépasse largement 20 s (opus2D : 13 656 fichiers, 6,1 Go, 47 s mesurées).
// Les bancs 154 simulent un Git bloqué : ils gardent l'ancienne borne de 20 s.
pub(crate) const WORKTREE_ADD_TIMEOUT: Duration =
    Duration::from_secs(if cfg!(test) { 20 } else { 300 });
const MAX_OUTPUT: usize = 1024 * 1024;
const MAX_TREE_OUTPUT: usize = 64 * 1024 * 1024;
const HOSTILE_CONFIG: &str = "^(filter\\..*\\.(smudge|clean|process)|include\\..*|includeif\\..*|extensions\\.partialclone|remote\\..*\\.promisor)$";

#[derive(Debug)]
pub(crate) struct GitOutput {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
}

impl GitOutput {
    pub fn success(&self) -> bool {
        self.code == Some(0)
    }

    fn workspace_complete(self) -> Result<String, String> {
        let code = worktree_failure_code(&self.stderr);
        self.complete().map_err(|error| format!("{code}: {error}"))
    }

    pub(crate) fn complete(self) -> Result<String, String> {
        if self.truncated {
            return Err("sortie Git tronquée : limite de lecture atteinte".into());
        }
        if !self.success() {
            return Err(format!("Git {:?} : {}", self.code, self.stderr.trim()));
        }
        Ok(self.stdout.trim_end().to_string())
    }
}

#[derive(Debug, Clone)]
pub(crate) struct WorkspacePreflight {
    pub toplevel: PathBuf,
    pub cwd: PathBuf,
    pub offset: PathBuf,
    pub worktree_dir: PathBuf,
    pub branch: Option<String>,
    pub base_commit: String,
    // Lu par les bancs d'inventaire (bornes de 127 chemins) ; non utilisé en production.
    #[cfg_attr(
        not(test),
        expect(
            dead_code,
            reason = "lu par les bancs d'inventaire ; non utilisé en production"
        )
    )]
    pub listed_paths: Vec<PathBuf>,
}

// Le contrat historique de `preflight` reste une `String` pour ses appelants
// existants. Le puits auto doit cependant distinguer une base définitivement
// absente d'une E/S Git (délai, troncature ou lancement impossible) afin de ne
// pas transformer une panne technique en refus durable.
#[derive(Debug)]
pub(crate) enum WorkspacePreflightError {
    Refused(String),
    Technical(String),
}

impl WorkspacePreflightError {
    pub(crate) fn into_legacy(self) -> String {
        match self {
            Self::Refused(error) | Self::Technical(error) => error,
        }
    }

    // La classe doit survivre au transport String du seul puits auto.
    pub(crate) fn into_admission(self, automatic: bool) -> String {
        match self {
            Self::Technical(error) if automatic => {
                format!("workspace_preflight_technical: {error}")
            }
            error => error.into_legacy(),
        }
    }
}

impl From<String> for WorkspacePreflightError {
    fn from(error: String) -> Self {
        Self::Technical(error)
    }
}

impl From<&'static str> for WorkspacePreflightError {
    fn from(error: &'static str) -> Self {
        Self::Technical(error.into())
    }
}

/// O(L), L longueur du nom ; contrôle syntaxique sans accès disque.
pub(crate) fn validate_branch(branch: &str) -> Result<(), String> {
    if branch.is_empty()
        || branch.len() > 100
        || !branch.as_bytes()[0].is_ascii_alphanumeric()
        || !branch
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._/-".contains(&c))
        || branch.contains("..")
        || branch.contains("//")
        || branch.contains("@{")
        || branch.ends_with('/')
        || branch.ends_with('.')
        || branch
            .split('/')
            .any(|component| component.starts_with('.') || component.ends_with(".lock"))
    {
        return Err("workspace_branch_invalid: nom de branche invalide".into());
    }
    Ok(())
}

/// O(L), L longueur de la référence ; aucune option ne traverse cette garde.
pub(crate) fn validate_base_ref(base_ref: &str) -> Result<(), String> {
    if base_ref.is_empty()
        || base_ref.len() > 200
        || base_ref.starts_with('-')
        || base_ref
            .chars()
            .any(|c| c.is_whitespace() || is_disallowed_control(c))
    {
        return Err("workspace_base_unavailable: référence de base invalide".into());
    }
    Ok(())
}

fn sha(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|c| c.is_ascii_hexdigit())
}

fn revision(value: &str) -> bool {
    validate_base_ref(value.strip_suffix("^{commit}").unwrap_or(value)).is_ok()
}

fn range(value: &str) -> bool {
    value
        .split_once("..")
        .is_some_and(|(base, head)| sha(base) && sha(head))
}

// Formes fermées, pas seulement noms de commandes : ni --output ni --config,
// ni -C/-c/--git-dir fourni par l'appelant ne peuvent atteindre Git.
fn allowed(args: &[&str]) -> bool {
    match args {
        ["--version"] => true,
        ["rev-parse", "--absolute-git-dir"] => true,
        ["ls-tree", "--full-tree", "-r", "-l", "-z", base] => sha(base),
        ["ls-files", "-v", "-z"] => true,
        ["cat-file", "--batch-command"] => true,
        ["read-tree", "-mu", "HEAD"] | ["write-tree"] => true,
        [
            "restore",
            "--source",
            source,
            "--worktree" | "--staged",
            "--",
            ".",
        ] => sha(source),
        [
            "status",
            "--porcelain=v1",
            "--ignored",
            "--untracked-files=normal",
        ] => true,
        [
            "config",
            "--local",
            "--no-includes",
            "--get",
            "bridget.worktreeProfile" | "extensions.worktreeConfig",
        ] => true,
        [
            "config",
            "--worktree",
            "--get",
            "core.sparseCheckout" | "core.sparseCheckoutCone",
        ] => true,
        ["config", "--no-includes", "--get", "bridget.compactFormat"] => true,
        ["config", "--worktree", "core.sparseCheckout", "true"]
        | ["config", "--worktree", "core.sparseCheckoutCone", "false"]
        | ["config", "--worktree", "index.sparse", "false"]
        | ["config", "--worktree", "bridget.compactFormat", "207"] => true,
        ["rev-parse", "--show-toplevel" | "--git-common-dir"] => true,
        ["rev-parse", "--short", "HEAD"] => true,
        ["rev-parse", "--verify", "--end-of-options", value] => revision(value),
        [
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            value,
        ] => revision(value),
        ["symbolic-ref", "-q" | "--quiet" | "--short", "HEAD"] => true,
        ["check-ref-format", "--branch", branch] => validate_branch(branch).is_ok(),
        ["check-ignore", "-q", "--", path] => !path.starts_with('-') && !path.contains('\0'),
        ["show-ref", "--verify", "--quiet", branch] => branch
            .strip_prefix("refs/heads/")
            .is_some_and(|branch| validate_branch(branch).is_ok()),
        ["config", "--no-includes", "--get-regexp", pattern] => *pattern == HOSTILE_CONFIG,
        [
            "config",
            "--local",
            "--no-includes",
            "--get",
            "remote.origin.url",
        ] => true,
        [
            "fetch",
            "--no-tags",
            "--no-write-fetch-head",
            "--no-recurse-submodules",
            "--",
            origin,
            commit,
        ] => Path::new(origin).is_absolute() && sha(commit),
        ["checkout-index", "--all"] => true,
        ["worktree", "repair", "--", path] => Path::new(path).is_absolute(),
        ["worktree", "list", "--porcelain"] | ["worktree", "list", "--porcelain", "-z"] => true,
        ["worktree", "add", "--", path, branch] => {
            validate_branch(branch).is_ok() && Path::new(path).is_absolute()
        }
        ["worktree", "add", "-b", branch, "--", path, base]
        | [
            "worktree",
            "add",
            "--no-checkout",
            "-b",
            branch,
            "--",
            path,
            base,
        ] => validate_branch(branch).is_ok() && Path::new(path).is_absolute() && sha(base),
        ["update-ref", "-d", reference, old] => {
            sha(old)
                && reference
                    .strip_prefix("refs/heads/")
                    .is_some_and(|branch| validate_branch(branch).is_ok())
        }
        ["rev-list", "--count", "--end-of-options", commits] => range(commits),
        [
            "log",
            "--max-count=50",
            "--format=%H%x1f%s",
            "--end-of-options",
            commits,
        ] => range(commits),
        ["status", "--porcelain=v1", "--untracked-files=normal"] => true,
        ["merge-base", "--is-ancestor", head, target] => sha(head) && sha(target),
        [
            "merge",
            "--ff-only",
            "--no-edit",
            "--no-stat",
            "--no-overwrite-ignore",
            target,
        ] => sha(target),
        _ => false,
    }
}

/// O(B), B sortie drainée ; mémoire retenue <= 1 Mio, attente bornée.
pub(crate) fn run_git(cwd: &Path, args: &[&str], timeout: Duration) -> Result<GitOutput, String> {
    capture(cwd, args, timeout, None)
}

// Trois sorties d'erreur partagent cette récolte bornée. SIGTERM concerne
// uniquement le Child attesté par spawn ; aucun groupe, aucun SIGKILL.
pub(crate) fn stop_git(child: &mut Child) -> Result<(), String> {
    if child
        .try_wait()
        .map_err(|error| error.to_string())?
        .is_some()
    {
        return Ok(());
    }
    // SAFETY: kill ne déréférence aucun pointeur ; ses arguments sont des entiers.
    if unsafe { libc::kill(child.id() as i32, libc::SIGTERM) } != 0 {
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::ESRCH) {
            return Err(error.to_string());
        }
    }
    let deadline = Instant::now() + Duration::from_millis(250);
    while Instant::now() < deadline {
        if child
            .try_wait()
            .map_err(|error| error.to_string())?
            .is_some()
        {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    Err("enfant Git non arrêté après SIGTERM".into())
}

// UNIQUE point de lancement. L'ancre privée sert au rapport : Git ignore alors
// le fichier .git modifiable de l'enfant et utilise les métadonnées enregistrées.
#[cfg(test)]
thread_local! {
    static STATUS_READS193: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}
#[cfg(all(test, target_os = "linux"))]
pub(crate) fn take_status_reads193() -> usize {
    STATUS_READS193.with(|count| count.replace(0))
}

// Construction commune : l'export brut ajoute uniquement la lecture littérale
// des objets ; les appels historiques gardent exactement leur environnement.
fn spawn_git(
    cwd: &Path,
    args: &[&str],
    anchor: Option<(&Path, &Path)>,
    stdin: Stdio,
    literal_objects: bool,
) -> Result<Child, String> {
    if !allowed(args) {
        return Err("commande Git hors liste blanche".into());
    }
    let mut command = Command::new("git");
    for (name, _) in
        std::env::vars_os().filter(|(name, _)| name.to_string_lossy().starts_with("GIT_"))
    {
        command.env_remove(name);
    }
    if literal_objects {
        command.env("GIT_NO_REPLACE_OBJECTS", "1");
    }
    command
        .env("LC_ALL", "C")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_SYSTEM", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_PAGER", "cat")
        .args([
            "--no-pager",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "protocol.allow=never",
            "-c",
            "log.showSignature=false",
            "-c",
            "diff.external=",
            "-c",
            "gc.auto=0",
            "-c",
            "maintenance.auto=false",
        ])
        .arg("-C")
        .arg(cwd);
    if args.first() == Some(&"merge") {
        command.args(["-c", "merge.autoStash=false"]);
    }
    if args.first() == Some(&"fetch") {
        // Seule une origine locale canonique, déjà liée au mapping, est admise.
        // Aucun transport réseau, helper remote, hook ou refspec fourni librement.
        command.env("GIT_ALLOW_PROTOCOL", "file").args([
            "-c",
            "protocol.file.allow=always",
            "-c",
            "fetch.writeCommitGraph=false",
        ]);
    }
    if let Some((git_dir, work_tree)) = anchor {
        command.arg(format!("--git-dir={}", git_dir.display()));
        command.arg(format!("--work-tree={}", work_tree.display()));
    }
    if args.first() == Some(&"log") {
        command
            .arg("log")
            .args(["--no-show-signature", "--no-textconv", "--no-ext-diff"])
            .args(&args[1..]);
    } else {
        command.args(args);
    }
    command
        .stdin(stdin)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("workspace_git_unsupported: Git indisponible : {error}"))
}

fn capture(
    cwd: &Path,
    args: &[&str],
    timeout: Duration,
    anchor: Option<(&Path, &Path)>,
) -> Result<GitOutput, String> {
    capture_with_objects(cwd, args, timeout, anchor, false)
}

fn capture_with_objects(
    cwd: &Path,
    args: &[&str],
    timeout: Duration,
    anchor: Option<(&Path, &Path)>,
    literal_objects: bool,
) -> Result<GitOutput, String> {
    #[cfg(test)]
    if args.first() == Some(&"status") {
        STATUS_READS193.with(|count| count.set(count.get() + 1));
    }

    let timeout = timeout.min(
        if args.first() == Some(&"worktree") && args.get(1) == Some(&"add")
            || args.first() == Some(&"read-tree")
            || args.first() == Some(&"restore")
            || args.first() == Some(&"checkout-index")
        {
            WORKTREE_ADD_TIMEOUT
        } else if args.first() == Some(&"fetch") {
            CREATE_TIMEOUT
        } else if matches!(args.first(), Some(&"ls-tree" | &"ls-files")) {
            INVENTORY_TIMEOUT
        } else {
            READ_TIMEOUT
        },
    );
    let started = Instant::now();
    let deadline = Instant::now() + timeout;
    if !allowed(args) {
        return Err("commande Git hors liste blanche".into());
    }
    // Chaque entrée réelle recontrôle le Git qui sera lancé. Pas de cache
    // global : le PATH d'un autre appel peut choisir un autre exécutable.
    if args != ["--version"] {
        capture(
            cwd,
            &["--version"],
            deadline.saturating_duration_since(Instant::now()),
            anchor,
        )?
        .complete()?;
    }
    if Instant::now() >= deadline {
        log_git_timeout234(args, timeout, started, 0, 0, "not_spawned");
        return Err("délai Git dépassé avant lancement".into());
    }
    let mut child = spawn_git(cwd, args, anchor, Stdio::null(), literal_objects)?;
    let mut stdout = child.stdout.take().ok_or("stdout Git indisponible")?;
    let mut stderr = child.stderr.take().ok_or("stderr Git indisponible")?;
    for fd in [stdout.as_raw_fd(), stderr.as_raw_fd()] {
        // SAFETY: fcntl avec une commande à argument entier ne déréférence aucun pointeur.
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        // SAFETY: fcntl avec une commande à argument entier ne déréférence aucun pointeur.
        if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
            let cause = io::Error::last_os_error();
            let stopped = stop_git(&mut child);
            return Err(format!(
                "canal Git non bloquant indisponible : {cause}; arrêt {stopped:?}"
            ));
        }
    }
    let mut out = Vec::new();
    let mut err = Vec::new();
    let mut truncated = false;
    let mut eof = [false; 2];
    let mut status = None;
    loop {
        let mut progressed = false;
        for (index, reader, bytes) in [
            (0, &mut stdout as &mut dyn Read, &mut out),
            (1, &mut stderr as &mut dyn Read, &mut err),
        ] {
            if eof[index] {
                continue;
            }
            let mut buffer = [0_u8; 8192];
            match reader.read(&mut buffer) {
                Ok(0) => eof[index] = true,
                Ok(count) => {
                    progressed = true;
                    // Comme T3, chaque flux garde son budget : stdout ne peut
                    // pas effacer le diagnostic stderr. Arbres/index : stdout 64 Mio ; autres : 1 Mio.
                    let maximum =
                        if index == 0 && matches!(args.first(), Some(&"ls-tree" | &"ls-files")) {
                            MAX_TREE_OUTPUT
                        } else {
                            MAX_OUTPUT
                        };
                    let remaining = maximum.saturating_sub(bytes.len());
                    bytes.extend_from_slice(&buffer[..count.min(remaining)]);
                    truncated |= count > remaining;
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(error) => {
                    let stopped = stop_git(&mut child);
                    return Err(format!(
                        "lecture Git impossible : {error}; arrêt {stopped:?}"
                    ));
                }
            }
        }
        if status.is_none() {
            status = child.try_wait().map_err(|error| error.to_string())?;
        }
        if status.is_some() && eof.iter().all(|eof| *eof) {
            break;
        }
        if Instant::now() >= deadline {
            let stopped = stop_git(&mut child);
            log_git_timeout234(
                args,
                timeout,
                started,
                out.len(),
                err.len(),
                if stopped.is_ok() {
                    "confirmed"
                } else {
                    "unconfirmed"
                },
            );
            return Err(format!("délai Git dépassé; arrêt {stopped:?}"));
        }
        // Pas de thread lecteur à rejoindre : un descendant gardant un pipe
        // ouvert ne peut prolonger le délai ni épuiser la mémoire.
        if !progressed {
            std::thread::sleep(Duration::from_millis(1));
        }
    }
    let output = GitOutput {
        code: status.and_then(|status| status.code()),
        stdout: String::from_utf8(out).map_err(|_| "sortie Git non UTF-8")?,
        stderr: String::from_utf8(err).map_err(|_| "erreur Git non UTF-8")?,
        truncated,
    };
    if args == ["--version"] {
        let version = output
            .stdout
            .strip_prefix("git version ")
            .and_then(|version| version.split_whitespace().next())
            .and_then(|version| {
                let mut parts = version.split('.');
                Some((
                    parts.next()?.parse::<u32>().ok()?,
                    parts.next()?.parse::<u32>().ok()?,
                ))
            });
        if !output.success() || output.truncated || version.is_none_or(|version| version < (2, 44))
        {
            return Err("workspace_git_unsupported: Git 2.44 ou plus est requis".into());
        }
    }
    Ok(output)
}

fn git_timeout_fact234(
    args: &[&str],
    budget: Duration,
    elapsed: Duration,
    stdout_retained: usize,
    stderr_retained: usize,
    stop: &str,
) -> serde_json::Value {
    // Seulement des libellés fermés : jamais argv, chemin, SHA ou stderr bruts.
    let (operation, command) = match args {
        ["ls-tree", "--full-tree", "-r", "-l", "-z", _] => (
            "tree_inventory",
            "git ls-tree --full-tree -r -l -z <commit>",
        ),
        ["ls-files", ..] => ("index_inventory", "git ls-files"),
        [
            "config",
            "--local",
            "--no-includes",
            "--get",
            "bridget.worktreeProfile",
        ] => (
            "compact_profile_config",
            "git config --local --no-includes --get bridget.worktreeProfile",
        ),
        [
            "config",
            "--local",
            "--no-includes",
            "--get",
            "extensions.worktreeConfig",
        ] => (
            "worktree_extension_config",
            "git config --local --no-includes --get extensions.worktreeConfig",
        ),
        ["--version"] => ("version_check", "git --version"),
        ["worktree", "add", ..] => ("worktree_add", "git worktree add"),
        ["read-tree", ..] => ("read_tree", "git read-tree"),
        ["config", ..] => ("config_read", "git config"),
        ["status", ..] => (
            "status_read",
            "git status --porcelain=v1 --untracked-files=normal",
        ),
        ["rev-parse", ..] => ("revision_read", "git rev-parse"),
        ["check-ignore", ..] => ("ignore_read", "git check-ignore"),
        ["worktree", ..] => ("worktree_read", "git worktree list --porcelain -z"),
        ["merge-base", ..] => ("ancestry_read", "git merge-base"),
        ["fetch", ..] => ("local_fetch", "git fetch"),
        ["merge", ..] => ("fast_forward", "git merge --ff-only"),
        ["log", ..] => ("history_read", "git log"),
        ["rev-list", ..] => ("history_count", "git rev-list"),
        ["diff", ..] => ("diff_read", "git diff"),
        ["update-ref", ..] => ("reference_update", "git update-ref"),
        ["cat-file", ..] => ("object_read", "git cat-file"),
        ["checkout-index", ..] => ("checkout_index", "git checkout-index"),
        ["ls-tree", ..] => ("tree_read", "git ls-tree"),
        _ => ("other_allowed_operation", "other allowed Git operation"),
    };
    serde_json::json!({"operation":operation,"command":command,
        "task_id":GIT_TASK234.with(|value| *value.borrow()),
        "budget_ms":budget.as_millis(),"elapsed_ms":elapsed.as_millis(),
        "stdout_retained_bytes":stdout_retained,"stderr_retained_bytes":stderr_retained,
        "stop":if matches!(stop,"confirmed"|"not_spawned") {stop} else {"unconfirmed"}})
}

fn log_git_timeout234(
    args: &[&str],
    budget: Duration,
    started: Instant,
    stdout_retained: usize,
    stderr_retained: usize,
    stop: &str,
) {
    eprintln!(
        "bridget_workspace_git_timeout {}",
        git_timeout_fact234(
            args,
            budget,
            started.elapsed(),
            stdout_retained,
            stderr_retained,
            stop
        )
    );
}

/// O(B), configuration commune + config.worktree, bornée, sans inclusion.
/// capture désactive les configurations globales/système ; l'extension Git
/// worktreeConfig est normale, son contenu garde les mêmes contrôles.
pub(crate) fn executable_configuration(cwd: &Path) -> Result<bool, String> {
    let output = run_git(
        cwd,
        &["config", "--no-includes", "--get-regexp", HOSTILE_CONFIG],
        READ_TIMEOUT,
    )?;
    if output.truncated {
        return Err("configuration Git tronquée".into());
    }
    match output.code {
        Some(0) => Ok(!output.stdout.is_empty()),
        Some(1) => Ok(false),
        _ => Err(format!(
            "configuration Git indisponible : {}",
            output.stderr.trim()
        )),
    }
}

/// Résout uniquement la référence source. Aucune création ni lecture des
/// préconditions du futur worktree sur cet hôte. Les commandes Git bornées
/// désactivent hooks, filtres externes, fsmonitor et accès réseau implicites.
pub(crate) fn resolve_source_commit(
    cwd: &Path,
    base_ref: Option<&str>,
) -> Result<String, WorkspacePreflightError> {
    let base = base_ref.unwrap_or("HEAD");
    validate_base_ref(base).map_err(WorkspacePreflightError::Refused)?;
    let base = format!("{base}^{{commit}}");
    // Code 1 : référence absente. Code 128 : dépôt invalide ou Git en échec.
    let base_output = run_git(
        cwd,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            &base,
        ],
        READ_TIMEOUT,
    )
    .map_err(|error| {
        WorkspacePreflightError::Technical(format!("workspace_base_unavailable: {error}"))
    })?;
    if base_output.truncated {
        return Err(WorkspacePreflightError::Technical(
            "workspace_base_unavailable: sortie Git tronquée à 1 Mio".into(),
        ));
    }
    if base_output.code == Some(1) {
        return Err(WorkspacePreflightError::Refused(
            "workspace_base_unavailable: référence de base inconnue".into(),
        ));
    }
    if !base_output.success() {
        return Err(WorkspacePreflightError::Technical(format!(
            "workspace_base_unavailable: Git {:?} indisponible",
            base_output.code
        )));
    }
    let base_commit = base_output.stdout.trim_end().to_string();
    if !sha(&base_commit) {
        return Err(WorkspacePreflightError::Technical(
            "workspace_base_unavailable: commit de base non SHA-1".into(),
        ));
    }
    Ok(base_commit)
}

// L'identité d'un dépôt est son adresse distante. Un dépôt qui n'en a pas ne
// quitte pas son poste : son propre chemin le désigne, sans lien symbolique,
// comme no_links dans prepare-project.py. Un chemin résolu par le système peut
// changer l'écriture des accents sur macOS : ne pas le comparer. Git rend 1
// quand l'adresse est absente ; tout autre échec ne prouve pas un dépôt lisible.
pub(crate) fn identity_matches(origin: &GitOutput, root: &Path, expected: &str) -> bool {
    if origin.truncated || !matches!(origin.code, Some(0 | 1)) {
        return false;
    }
    origin.success() && origin.stdout.trim_end_matches(['\r', '\n']) == expected
        || root.is_absolute() && root == Path::new(expected) && without_symlink(root)
}

// Chaque dossier est examiné sans barre finale ni « /. », qui feraient suivre
// le lien par le système. Un dossier illisible ne prouve rien : refuser.
fn without_symlink(root: &Path) -> bool {
    let mut prefix = PathBuf::new();
    root.components().all(|part| {
        prefix.push(part);
        match part {
            std::path::Component::RootDir => true,
            std::path::Component::Normal(_) => std::fs::symlink_metadata(&prefix)
                .is_ok_and(|entry| !entry.file_type().is_symlink()),
            _ => false,
        }
    })
}

// Le miroir configuré est lu sans modifier le checkout pendant Probe.
// Un origin réseau reste un prérequis explicite : aucune connexion cachée.
fn local_origin(cwd: &Path) -> Result<PathBuf, String> {
    let origin = run_git(
        cwd,
        &[
            "config",
            "--local",
            "--no-includes",
            "--get",
            "remote.origin.url",
        ],
        READ_TIMEOUT,
    )?
    .complete()?;
    let path = PathBuf::from(origin);
    if !path.is_absolute()
        || path.canonicalize().map_err(|e| e.to_string())? != path
        || !path.is_dir()
    {
        return Err(
            "workspace_base_unavailable: commit absent et aucun miroir local configuré".into(),
        );
    }
    if executable_configuration(&path)? {
        return Err(
            "workspace_repo_unsupported: configuration du miroir local non prise en charge".into(),
        );
    }
    Ok(path)
}

pub(crate) fn remote_source_commit(
    cwd: &Path,
    base_ref: Option<&str>,
) -> Result<String, WorkspacePreflightError> {
    match resolve_source_commit(cwd, base_ref) {
        Err(WorkspacePreflightError::Refused(error))
            if error == "workspace_base_unavailable: référence de base inconnue" =>
        {
            let origin = local_origin(cwd).map_err(WorkspacePreflightError::Refused)?;
            resolve_source_commit(&origin, base_ref)
        }
        result => result,
    }
}

/// Après sélection seulement : importer les objets exacts, sans modifier HEAD,
/// branche, index, FETCH_HEAD, réglage Git ni contenu du checkout partagé.
pub(crate) fn import_remote_commit(cwd: &Path, commit: &str) -> Result<(), String> {
    if !sha(commit) {
        return Err("workspace_base_unavailable: commit invalide".into());
    }
    match resolve_source_commit(cwd, Some(commit)) {
        Ok(actual) if actual == commit => return Ok(()),
        Err(WorkspacePreflightError::Refused(error))
            if error == "workspace_base_unavailable: référence de base inconnue" => {}
        result => {
            return Err(result.err().map_or_else(
                || "expected_base_commit_mismatch".into(),
                WorkspacePreflightError::into_legacy,
            ));
        }
    }
    if executable_configuration(cwd)? {
        return Err("workspace_repo_unsupported: configuration cible non prise en charge".into());
    }
    let origin = local_origin(cwd)?;
    let actual = resolve_source_commit(&origin, Some(commit))
        .map_err(WorkspacePreflightError::into_legacy)?;
    if actual != commit {
        return Err("expected_base_commit_mismatch".into());
    }
    run_git(
        cwd,
        &[
            "fetch",
            "--no-tags",
            "--no-write-fetch-head",
            "--no-recurse-submodules",
            "--",
            origin.to_str().ok_or("workspace_path_unsafe")?,
            commit,
        ],
        CREATE_TIMEOUT,
    )?
    .workspace_complete()?;
    let actual =
        resolve_source_commit(cwd, Some(commit)).map_err(WorkspacePreflightError::into_legacy)?;
    if actual != commit {
        return Err("expected_base_commit_mismatch".into());
    }
    Ok(())
}

/// Préparation Shared : le probe reste en lecture. Un dossier déjà au bon
/// commit conserve son comportement historique (y compris des edits locaux).
/// Pour déplacer HEAD : dossier propre, racine entière autorisée et FF seulement.
pub(crate) fn shared_refresh_needed(
    root: &Path,
    expected: &str,
) -> Result<bool, bridget_transport::protocol::CandidateProbeRefusal> {
    use bridget_transport::protocol::CandidateProbeRefusal as R;
    if !sha(expected) {
        return Err(R::WorkspaceBaseUnavailable);
    }
    let head = resolve_source_commit(root, None).map_err(|_| R::WorkspaceUnavailable)?;
    if head == expected {
        return Ok(false);
    }
    let top = run_git(root, &["rev-parse", "--show-toplevel"], READ_TIMEOUT)
        .and_then(GitOutput::complete)
        .map_err(|_| R::WorkspaceUnavailable)?;
    if Path::new(&top).canonicalize().ok().as_deref() != Some(root)
        || executable_configuration(root).map_err(|_| R::WorkspaceUnavailable)?
    {
        return Err(R::WorkspaceUnavailable);
    }
    let status = run_git(
        root,
        &["status", "--porcelain=v1", "--untracked-files=normal"],
        READ_TIMEOUT,
    )
    .and_then(GitOutput::complete)
    .map_err(|_| R::WorkspaceUnavailable)?;
    if !status.is_empty() {
        return Err(R::WorkspaceDirty);
    }
    let source = match resolve_source_commit(root, Some(expected)) {
        Ok(actual) if actual == expected => root.to_path_buf(),
        Err(WorkspacePreflightError::Refused(_)) => {
            local_origin(root).map_err(|_| R::WorkspaceBaseUnavailable)?
        }
        _ => return Err(R::WorkspaceBaseUnavailable),
    };
    if resolve_source_commit(&source, Some(expected))
        .ok()
        .as_deref()
        != Some(expected)
    {
        return Err(R::WorkspaceBaseUnavailable);
    }
    let ancestor = run_git(
        &source,
        &["merge-base", "--is-ancestor", &head, expected],
        READ_TIMEOUT,
    )
    .map_err(|_| R::WorkspaceUnavailable)?;
    match (ancestor.code, ancestor.truncated) {
        (Some(0), false) => Ok(true),
        (Some(1), false) => Err(R::WorkspaceDiverged),
        _ => Err(R::WorkspaceBaseUnavailable),
    }
}

/// Appelé seulement par Prepare du candidat élu, après ses droits et sous
/// l'exclusion des missions connues du worker. Jamais reset/stash/clean.
pub(crate) fn refresh_shared(root: &Path, expected: &str) -> Result<(), String> {
    if !shared_refresh_needed(root, expected).map_err(|r| format!("{r:?}"))? {
        return Ok(());
    }
    import_remote_commit(root, expected)?;
    // Relire après import : une écriture concurrente ne devient pas un reset.
    if shared_refresh_needed(root, expected).map_err(|r| format!("{r:?}"))? {
        run_git(
            root,
            &[
                "merge",
                "--ff-only",
                "--no-edit",
                "--no-stat",
                "--no-overwrite-ignore",
                expected,
            ],
            READ_TIMEOUT,
        )?
        .complete()?;
    }
    if resolve_source_commit(root, None).map_err(WorkspacePreflightError::into_legacy)? != expected
    {
        return Err("expected_base_commit_mismatch".into());
    }
    Ok(())
}

pub(crate) fn preflight_remote(
    cwd: &Path,
    base_ref: Option<&str>,
    branch: Option<&str>,
) -> Result<WorkspacePreflight, String> {
    preflight_on_host(cwd, base_ref, branch, true).map_err(WorkspacePreflightError::into_legacy)
}

/// O(B+w), B configuration/sorties bornées, w worktrees listés. Aucune écriture.
#[cfg(test)]
pub(crate) fn preflight(
    cwd: &Path,
    base_ref: Option<&str>,
    branch: Option<&str>,
) -> Result<WorkspacePreflight, String> {
    preflight_classified(cwd, base_ref, branch).map_err(WorkspacePreflightError::into_legacy)
}

/// Variante interne : seul le puits d'admission auto consulte la classe de
/// l'échec. Les autres appelants gardent la chaîne historique via `preflight`.
pub(crate) fn preflight_classified(
    cwd: &Path,
    base_ref: Option<&str>,
    branch: Option<&str>,
) -> Result<WorkspacePreflight, WorkspacePreflightError> {
    preflight_on_host(cwd, base_ref, branch, false)
}

fn preflight_on_host(
    cwd: &Path,
    base_ref: Option<&str>,
    branch: Option<&str>,
    remote: bool,
) -> Result<WorkspacePreflight, WorkspacePreflightError> {
    run_git(cwd, &["--version"], READ_TIMEOUT)?.complete()?;
    let cwd = cwd
        .canonicalize()
        .map_err(|error| format!("workspace_not_git: {error}"))?;
    let top = run_git(&cwd, &["rev-parse", "--show-toplevel"], READ_TIMEOUT)
        .and_then(GitOutput::complete)
        .map_err(|error| format!("workspace_not_git: {error}"))?;
    let toplevel = PathBuf::from(top)
        .canonicalize()
        .map_err(|error| format!("workspace_not_git: {error}"))?;
    let offset = cwd
        .strip_prefix(&toplevel)
        .map_err(|_| {
            WorkspacePreflightError::Refused("workspace_path_unsafe: dossier hors dépôt".into())
        })?
        .to_path_buf();
    if executable_configuration(&cwd)
        .map_err(|error| format!("workspace_repo_unsupported: {error}"))?
    {
        return Err(WorkspacePreflightError::Refused(
            "workspace_repo_unsupported: filtre, inclusion ou clone partiel".into(),
        ));
    }
    let base_commit = if remote {
        remote_source_commit(&cwd, base_ref)?
    } else {
        resolve_source_commit(&cwd, base_ref)?
    };
    if let Some(branch) = branch {
        validate_branch(branch)?;
        run_git(
            &cwd,
            &["check-ref-format", "--branch", branch],
            READ_TIMEOUT,
        )
        .and_then(GitOutput::complete)
        .map_err(|error| format!("workspace_branch_invalid: {error}"))?;
        let reference = format!("refs/heads/{branch}");
        let exists = run_git(
            &cwd,
            &["show-ref", "--verify", "--quiet", &reference],
            READ_TIMEOUT,
        )
        .map_err(|error| {
            format!("workspace_branch_invalid: lecture de branche indisponible : {error}")
        })?;
        if exists.success() {
            return Err("workspace_branch_exists: la branche existe déjà".into());
        }
        if exists.code != Some(1) || exists.truncated {
            return Err("workspace_branch_invalid: lecture de branche impossible".into());
        }
    }
    let worktree_dir = cwd.join(".worktrees");
    match fs::symlink_metadata(&worktree_dir) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
            return Err(WorkspacePreflightError::Refused(
                "workspace_path_unsafe: .worktrees doit être un vrai dossier".into(),
            ));
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("workspace_path_unsafe: {error}").into()),
    }
    let ignored = run_git(
        &cwd,
        &["check-ignore", "-q", "--", ".worktrees/x"],
        READ_TIMEOUT,
    )
    .map_err(|error| {
        format!("workspace_dir_not_ignored: lecture de l'exclusion indisponible : {error}")
    })?;
    if !ignored.success() || ignored.truncated {
        return Err("workspace_dir_not_ignored: .worktrees/ doit être ignoré".into());
    }
    let list = run_git(
        &cwd,
        &["worktree", "list", "--porcelain", "-z"],
        READ_TIMEOUT,
    )
    .and_then(GitOutput::complete)
    .map_err(|error| {
        format!(
            "workspace_create_failed: liste des worktrees indisponible avant création : {error}"
        )
    })?;
    let listed_paths = list
        .split('\0')
        .filter_map(|field| field.strip_prefix("worktree "))
        .map(PathBuf::from)
        .filter(|path| path.starts_with(&worktree_dir))
        .collect::<Vec<_>>();
    Ok(WorkspacePreflight {
        toplevel,
        cwd,
        offset,
        worktree_dir,
        branch: branch.map(str::to_string),
        base_commit,
        listed_paths,
    })
}

// O(B), B sortie Git déjà bornée. Comme T3, seuls les diagnostics Git
// classés sortent vers le parent ; aucun chemin, URL ou stderr brut transmis.
fn worktree_failure_code(stderr: &str) -> &'static str {
    for line in stderr.lines().map(str::trim) {
        if !line.starts_with("fatal:") && !line.starts_with("error:") {
            continue;
        }
        if line.ends_with("No space left on device") || line.ends_with("Disk quota exceeded") {
            return "workspace_disk_full";
        }
        if line.ends_with("Permission denied") || line.ends_with("Read-only file system") {
            return "workspace_access_denied";
        }
    }
    "workspace_create_failed"
}

/// Même lecture de capacité pour les worktrees et les vues de commit.
/// Mesure instantanée, sans réservation ni quota par nombre de travaux.
pub(super) fn available_space(directory: &fs::File) -> io::Result<(u128, u128)> {
    use std::os::fd::AsRawFd;
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: les pointeurs passés à fstatvfs désignent des variables locales valides pendant l'appel.
    if unsafe { libc::fstatvfs(directory.as_raw_fd(), stat.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: l'appel système précédent a retourné un succès garantissant l'initialisation complète de la structure par le noyau.
    let stat = unsafe { stat.assume_init() };
    let block = if stat.f_frsize > 0 {
        stat.f_frsize as u128
    } else {
        stat.f_bsize as u128
    };
    if block == 0 {
        return Err(io::Error::other("taille de bloc inconnue"));
    }
    Ok(((stat.f_bavail as u128).saturating_mul(block), block))
}

/// O(f), f fichiers extraits par Git. Seule une extraction échouée retire sa
/// branche neuve inutilisée ; aucun retrait sur échec tardif.
pub(crate) fn create(
    preflight: &WorkspacePreflight,
    task_id: &str,
) -> Result<WorkspaceRecord, String> {
    let task =
        uuid::Uuid::parse_str(task_id).map_err(|_| "workspace_path_unsafe: task_id invalide")?;
    let _git_task = GitTask234::enter(task);
    let task8 = &task.simple().to_string()[..8];
    let path = preflight.worktree_dir.join(task8);
    let branch = preflight
        .branch
        .clone()
        .unwrap_or_else(|| format!("bridget/{task8}"));
    let residue = |code: &str, error: String| {
        format!(
            "{code}: {error}; chemin {}; branche {branch}",
            path.display()
        )
    };
    if preflight.cwd.canonicalize().ok().as_ref() != Some(&preflight.cwd)
        || preflight.toplevel.canonicalize().ok().as_ref() != Some(&preflight.toplevel)
        || preflight.worktree_dir != preflight.cwd.join(".worktrees")
    {
        return Err(residue(
            "workspace_path_unsafe",
            "racine canonique modifiée".into(),
        ));
    }
    match fs::symlink_metadata(&preflight.worktree_dir) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
            return Err(residue(
                "workspace_path_unsafe",
                ".worktrees remplacé".into(),
            ));
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(residue("workspace_path_unsafe", error.to_string())),
    }
    if executable_configuration(&preflight.cwd)? {
        return Err("workspace_repo_unsupported: filtre, inclusion ou clone partiel".into());
    }
    let path_text = path
        .to_str()
        .ok_or_else(|| residue("workspace_path_unsafe", "chemin non UTF-8".into()))?;
    // Deux `git worktree add` simultanés dans un même dépôt se gênent : l'un
    // lit le dossier à moitié créé de l'autre (commondir absent). Un verrou
    // par dépôt sérialise l'extraction sans bloquer les autres projets.
    let lock = extraction_lock(&preflight.toplevel);
    let _serialized = lock.lock().recover_poison();
    let compact = crate::workspace_failure::stage(
        bridget_transport::protocol::WorkspacePrepareStage::CompactPlan,
        compact::plan(preflight),
    )?;
    // Git classe encore ENOSPC/EDQUOT pendant l'extraction : aucune prédiction
    // ni réservation n'empêche un autre processus de consommer le disque.
    let capacity_root = if preflight.worktree_dir.is_dir() {
        &preflight.worktree_dir
    } else {
        &preflight.cwd
    };
    use std::os::unix::fs::OpenOptionsExt;
    let directory = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(capacity_root)
        .map_err(|error| format!("workspace_storage_space_unavailable: {error}"))?;
    let (available, _) = available_space(&directory)
        .map_err(|error| format!("workspace_storage_space_unavailable: {error}"))?;
    let needed = if let Some(plan) = compact.as_ref() {
        plan.selected_bytes as u128
    } else {
        // Le Git déjà présent fournit les tailles sans extraire les objets.
        // L'inventaire réutilise son budget 64 Mio / 60 s, pas le nombre de WT.
        let listing = run_git(
            &preflight.cwd,
            &[
                "ls-tree",
                "--full-tree",
                "-r",
                "-l",
                "-z",
                &preflight.base_commit,
            ],
            INVENTORY_TIMEOUT,
        )?
        .complete()?;
        let mut bytes = 0u128;
        for row in listing.split('\0').filter(|row| !row.is_empty()) {
            let (metadata, _) = row
                .split_once('\t')
                .ok_or("workspace_repo_unsupported: arbre Git illisible")?;
            let fields: Vec<_> = metadata.split_whitespace().collect();
            if fields.len() != 4 {
                return Err("workspace_repo_unsupported: arbre Git illisible".into());
            }
            if fields[1] == "blob" {
                bytes = bytes
                    .checked_add(
                        fields[3]
                            .parse::<u64>()
                            .map_err(|_| "workspace_repo_unsupported: taille Git illisible")?
                            as u128,
                    )
                    .ok_or("workspace_repo_unsupported: tailles Git excessives")?;
            }
        }
        bytes
    };
    if available == 0 || available < needed {
        return Err(format!(
            "workspace_disk_full: espace disponible {available} octets, fichiers prévus {needed} octets ; aucune réservation ni extraction effectuée"
        ));
    }
    let mut checkout_args = vec!["worktree", "add"];
    if compact.is_some() {
        checkout_args.push("--no-checkout");
    }
    checkout_args.extend(["-b", &branch, "--", path_text, &preflight.base_commit]);
    let checkout = run_git(&preflight.cwd, &checkout_args, WORKTREE_ADD_TIMEOUT);
    let code = checkout
        .as_ref()
        .map_or("workspace_create_failed", |output| {
            worktree_failure_code(&output.stderr)
        });
    if let Err(error) = checkout.and_then(GitOutput::complete) {
        // Git crée la branche avant l'extraction. Sans retrait, la reprise de
        // la même demande serait refusée (workspace_branch_exists). Le retrait
        // est conditionnel : la branche doit encore désigner la base exacte et
        // aucun worktree enregistré ne doit l'utiliser. Aucun commit n'est perdu.
        let released = release_unused_branch(&preflight.cwd, &branch, &preflight.base_commit);
        return Err(residue(
            code,
            format!("{error}; branche retirée : {released}"),
        ));
    }
    if let Some(plan) = compact {
        crate::workspace_failure::stage(
            bridget_transport::protocol::WorkspacePrepareStage::CompactApply,
            compact::apply(&path, plan),
        )
        .map_err(|e| {
            let code = compact::failure_code(&e);
            residue(code, e)
        })?;
    }
    let canonical = path
        .canonicalize()
        .map_err(|error| residue("workspace_path_unsafe", error.to_string()))?;
    let child_path = path.join(&preflight.offset);
    if compact::is_compact(&path) && !child_path.exists() {
        fs::create_dir_all(&child_path).map_err(|e| {
            let error = compact::io_failure(e);
            residue(compact::failure_code(&error), error)
        })?;
    }
    if canonical != path
        || !canonical.starts_with(&preflight.cwd)
        || child_path.canonicalize().ok().as_ref() != Some(&child_path)
    {
        return Err(residue(
            "workspace_path_unsafe",
            "worktree ou décalage non canonique".into(),
        ));
    }
    protect_branch(&preflight.toplevel, &branch).map_err(|error| {
        residue(
            "workspace_create_failed",
            format!("protection impossible, worktree et branche conservés : {error}"),
        )
    })?;
    Ok(WorkspaceRecord {
        salvage: None,
        strategy: WorkspaceStrategy::Worktree,
        commit_view: None,
        state: WorkspaceState::Active,
        toplevel: preflight.toplevel.to_string_lossy().into_owned(),
        path: path_text.into(),
        branch,
        base_commit: preflight.base_commit.clone(),
        head_commit: None,
        branch_commit: None,
        head_on_branch: None,
        commit_count: None,
        commits: Vec::new(),
        truncated: false,
        dirty: None,
    })
}

// O(w), w entrées du registre des worktrees. Comparer-et-supprimer atomique :
// update-ref refuse si la branche a bougé depuis la base.
fn release_unused_branch(cwd: &Path, branch: &str, base: &str) -> bool {
    let reference = format!("refs/heads/{branch}");
    let used = run_git(
        cwd,
        &["worktree", "list", "--porcelain", "-z"],
        READ_TIMEOUT,
    )
    .and_then(GitOutput::complete)
    .map(|list| {
        list.split('\0')
            .any(|field| field == format!("branch {reference}"))
    });
    let unprotected = branch_marker(cwd, branch).is_ok_and(|marker| {
        matches!(fs::symlink_metadata(marker), Err(e) if e.kind() == io::ErrorKind::NotFound)
    });
    if used != Ok(false) || !unprotected {
        return false;
    }
    run_git(cwd, &["update-ref", "-d", &reference, base], READ_TIMEOUT)
        .is_ok_and(|output| output.success())
}

fn extraction_lock(root: &Path) -> std::sync::Arc<std::sync::Mutex<()>> {
    static LOCKS: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<PathBuf, std::sync::Arc<std::sync::Mutex<()>>>>,
    > = std::sync::OnceLock::new();
    let mut locks = LOCKS.get_or_init(Default::default).lock().recover_poison();
    std::sync::Arc::clone(locks.entry(root.to_path_buf()).or_default())
}

// Conservé dans le répertoire commun même après "git worktree remove".
// Le nom ne dépend jamais directement d'une référence fournie par le client.
fn branch_marker(root: &Path, branch: &str) -> Result<PathBuf, String> {
    use sha2::{Digest, Sha256};
    let common =
        root.join(run_git(root, &["rev-parse", "--git-common-dir"], READ_TIMEOUT)?.complete()?);
    let common = common.canonicalize().map_err(|e| e.to_string())?;
    let dir = common.join("bridget-resume");
    if dir.is_symlink() {
        return Err("workspace_path_unsafe".into());
    }
    Ok(dir.join(format!("{:x}", Sha256::digest(branch.as_bytes()))))
}

fn protect_branch(root: &Path, branch: &str) -> Result<(), String> {
    let path = branch_marker(root, branch)?;
    bridget_transport::fsutil::write_private_file_atomic(&path, b"1").map_err(|e| e.to_string())
}

/// Contrôle en lecture seule, y compris avant l'admission distante.
pub(crate) fn inspect_retained(record: &WorkspaceRecord) -> Result<(), String> {
    retained_report(record).map(|_| ())
}

fn retained_report(record: &WorkspaceRecord) -> Result<Option<WorkspaceRecord>, String> {
    let root = Path::new(&record.toplevel);
    let path = Path::new(&record.path);
    let conflict = "workspace_path_unsafe";
    let dir = path.parent().ok_or(conflict)?;
    let parent = dir.parent().ok_or(conflict)?;
    validate_branch(&record.branch)?;
    if record.commit_view.is_some()
        || !matches!(record.strategy, WorkspaceStrategy::Worktree)
        || !root.is_absolute()
        || !parent.starts_with(root)
        || dir != parent.join(".worktrees")
        || parent.canonicalize().ok().as_deref() != Some(parent)
        || dir.is_symlink()
        || path.is_symlink()
        || !path
            .file_name()
            .and_then(|v| v.to_str())
            .is_some_and(|id| id.len() == 8 && id.bytes().all(|b| b.is_ascii_hexdigit()))
        || executable_configuration(root)?
        || Path::new(&run_git(parent, &["rev-parse", "--show-toplevel"], READ_TIMEOUT)?.complete()?)
            != root
    {
        return Err(conflict.into());
    }
    let reference = format!("refs/heads/{}", record.branch);
    let found = run_git(
        root,
        &["show-ref", "--verify", "--quiet", &reference],
        READ_TIMEOUT,
    )?;
    if found.code == Some(1) {
        return Err("resume_workspace_missing".into());
    }
    found.complete().map_err(|_| conflict)?;
    if !path.try_exists().map_err(|_| conflict)? {
        return Ok(None);
    }
    // Une restauration interrompue peut avoir laissé un dossier sans
    // fichier de liaison. Le registre parent à lui seul ne suffit plus.
    if !fs::symlink_metadata(path.join(".git")).is_ok_and(|m| m.is_file()) {
        return Err(conflict.into());
    }
    let report = report(record).map_err(|_| conflict)?;
    if report.head_on_branch != Some(true) {
        return Err(conflict.into());
    }
    Ok(Some(report))
}

/// Aucune création de branche ni réinitialisation. Si seul le dossier
/// manque, conserver le registre Git et son index, même après un incident.
pub(crate) fn restore_retained(record: &WorkspaceRecord) -> Result<WorkspaceRecord, String> {
    let root = Path::new(&record.toplevel);
    let path = Path::new(&record.path);
    let conflict = "workspace_path_unsafe";
    let lock = extraction_lock(root);
    let _guard = lock.lock().recover_poison();
    if let Some(report) = retained_report(record)? {
        protect_branch(root, &record.branch)?;
        return salvage::recover(report, false);
    }
    // Une protection impossible ne doit pas laisser une extraction partielle.
    protect_branch(root, &record.branch)?;
    let list = run_git(
        root,
        &["worktree", "list", "--porcelain", "-z"],
        READ_TIMEOUT,
    )?
    .complete()?;
    if let Some(entry) = list.split("\0\0").find(|entry| {
        entry
            .split('\0')
            .next()
            .is_some_and(|field| field == format!("worktree {}", record.path))
    }) {
        let branch = format!("branch refs/heads/{}", record.branch);
        if !entry.split('\0').any(|value| value == branch)
            || entry.split('\0').any(|v| v.starts_with("locked"))
        {
            return Err(conflict.into());
        }
        let parent = path.parent().ok_or(conflict)?;
        if !parent.try_exists().map_err(|_| conflict)? {
            fs::create_dir(parent).map_err(|_| conflict)?;
        }
        // L'ancre Git exige le chemin final. Extraire sous un nom privé
        // puis publier par renommage seulement si ce chemin est encore
        // notre dossier vide. Un fichier concurrent empêche le renommage.
        use std::os::unix::fs::{DirBuilderExt, MetadataExt};
        let staging = parent.join(format!(".restore-{}", uuid::Uuid::new_v4().simple()));
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700).create(path).map_err(|_| conflict)?;
        let own = fs::symlink_metadata(path).map_err(|_| conflict)?;
        let ours = || {
            fs::symlink_metadata(path)
                .is_ok_and(|m| m.is_dir() && m.dev() == own.dev() && m.ino() == own.ino())
        };
        let build = || -> Result<(), String> {
            let (admin, checkout) = report_anchor(record).map_err(|_| conflict)?;
            if report_at(record, &admin, &checkout)
                .map_err(|_| conflict)?
                .head_on_branch
                != Some(true)
            {
                return Err(conflict.into());
            }
            capture(
                &staging,
                &["checkout-index", "--all"],
                WORKTREE_ADD_TIMEOUT,
                Some((&admin, &staging)),
            )?
            .complete()
            .map_err(|_| conflict)?;
            use std::io::Write;
            let mut file = fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(staging.join(".git"))
                .map_err(|_| conflict)?;
            writeln!(file, "gitdir: {}", admin.display()).map_err(|_| conflict)?;
            if !ours() {
                return Err(conflict.into());
            }
            fs::rename(&staging, path).map_err(|_| conflict.into())
        };
        let result = if builder.create(&staging).is_ok() {
            let result = build();
            if result.is_err() {
                let _ = fs::remove_dir_all(&staging);
            }
            result
        } else {
            Err(conflict.into())
        };
        if let Err(error) = result {
            if ours() {
                let _ = fs::remove_dir(path);
            }
            return Err(error);
        }
    } else {
        run_git(
            root,
            &["worktree", "add", "--", &record.path, &record.branch],
            WORKTREE_ADD_TIMEOUT,
        )?
        .complete()
        .map_err(|_| conflict)?;
    }
    let report = report(record).map_err(|_| conflict)?;
    if report.head_on_branch != Some(true) {
        return Err(conflict.into());
    }
    salvage::recover(report, true)
}

// O(a+w), a ancêtres du parent, w entrées du registre (sortie/fichiers bornés).
// Le parent est la source de confiance. On ne lit JAMAIS path/.git enfant.
fn report_anchor(workspace: &WorkspaceRecord) -> Result<(PathBuf, PathBuf), String> {
    use std::os::unix::fs::OpenOptionsExt;
    let path = PathBuf::from(&workspace.path);
    if path.canonicalize().ok().as_ref() != Some(&path) {
        return Err("worktree absent ou chemin remplacé".into());
    }
    let parent = PathBuf::from(&workspace.toplevel);
    if path == parent || !path.starts_with(&parent) {
        return Err("ancre du parent hors de la structure attendue".into());
    }
    let mut candidates = parent
        .ancestors()
        .filter_map(|ancestor| {
            let candidate = ancestor.join(".git");
            fs::symlink_metadata(&candidate)
                .ok()
                .filter(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
                .and_then(|_| candidate.canonicalize().ok())
        })
        .collect::<Vec<_>>();
    let parent_common = (|| {
        // Un principal déjà worktree lié peut avoir sa metadata hors de tous
        // ses ancêtres. Le parent reste externe au worktree que l'on rapporte.
        let text = run_git(&parent, &["rev-parse", "--git-common-dir"], READ_TIMEOUT)
            .and_then(GitOutput::complete)
            .ok()?;
        let candidate = PathBuf::from(text);
        let candidate = if candidate.is_absolute() {
            candidate
        } else {
            parent.join(candidate)
        };
        let metadata = fs::symlink_metadata(&candidate).ok()?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return None;
        }
        candidate.canonicalize().ok()
    })();
    if let Some(common) = parent_common
        && !candidates.contains(&common)
    {
        candidates.push(common);
    }
    let expected_gitfile = path.join(".git");
    for common in candidates {
        let registry = common.join("worktrees");
        let Ok(registry_metadata) = fs::symlink_metadata(&registry) else {
            continue;
        };
        if !registry_metadata.is_dir() || registry_metadata.file_type().is_symlink() {
            continue;
        }
        for (index, entry) in fs::read_dir(&registry)
            .map_err(|error| error.to_string())?
            .enumerate()
        {
            if index >= 4096 {
                return Err("registre Git trop grand".into());
            }
            let Ok(entry) = entry else {
                continue;
            };
            let Ok(metadata) = entry.file_type() else {
                continue;
            };
            if !metadata.is_dir() || metadata.is_symlink() {
                continue;
            }
            let directory = entry.path();
            if directory.canonicalize().ok().as_ref() != Some(&directory) {
                continue;
            }
            let gitdir = directory.join("gitdir");
            // Un voisin peut être encore en création ou illisible. Il ne prouve
            // rien sur la cible ; celle-ci doit toujours avoir sa propre ancre.
            let Ok(file) = fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(&gitdir)
            else {
                continue;
            };
            let Ok(metadata) = file.metadata() else {
                continue;
            };
            if !metadata.is_file() {
                continue;
            }
            let mut bytes = Vec::new();
            if file.take(8193).read_to_end(&mut bytes).is_err() {
                continue;
            }
            if bytes.len() > 8192 {
                continue;
            }
            let Ok(text) = String::from_utf8(bytes) else {
                continue;
            };
            if Path::new(text.trim_end()) == expected_gitfile {
                return Ok((directory, path));
            }
        }
    }
    Err("worktree absent du registre Git du parent".into())
}

/// O(B+50), sorties bornées et 50 commits ; faits inconnus renvoyés en erreur.
pub(crate) fn report(workspace: &WorkspaceRecord) -> Result<WorkspaceRecord, String> {
    if matches!(workspace.strategy, WorkspaceStrategy::CommitView) {
        return commit_view::report_view(workspace);
    }

    if workspace.commit_view.is_some() {
        return Err(
            "workspace_record_invalid: conserver le dossier ; ancre de vue sur un worktree".into(),
        );
    }
    let (git_dir, path) = report_anchor(workspace)?;
    report_at(workspace, &git_dir, &path)
}

fn report_at(
    workspace: &WorkspaceRecord,
    git_dir: &Path,
    path: &Path,
) -> Result<WorkspaceRecord, String> {
    let read = |args: &[&str]| capture(path, args, READ_TIMEOUT, Some((git_dir, path)));
    let configuration = read(&["config", "--no-includes", "--get-regexp", HOSTILE_CONFIG])?;
    if configuration.truncated || configuration.code != Some(1) {
        return Err("rapport indisponible (configuration exécutable ou illisible)".into());
    }
    let head = read(&["rev-parse", "--verify", "--end-of-options", "HEAD"])?.complete()?;
    if !sha(&head) {
        return Err("tête Git non SHA-1".into());
    }
    let symbolic = read(&["symbolic-ref", "-q", "HEAD"])?;
    if symbolic.truncated || !matches!(symbolic.code, Some(0 | 1)) {
        return Err("branche courante illisible".into());
    }
    let reference = format!("refs/heads/{}", workspace.branch);
    let branch = read(&["rev-parse", "--verify", "--end-of-options", &reference])?.complete()?;
    if !sha(&branch) || !sha(&workspace.base_commit) {
        return Err("branche ou base Git non SHA-1".into());
    }
    let range = format!("{}..{head}", workspace.base_commit);
    let count = read(&["rev-list", "--count", "--end-of-options", &range])?
        .complete()?
        .parse::<u32>()
        .map_err(|_| "nombre de commits illisible")?;
    let log = read(&[
        "log",
        "--max-count=50",
        "--format=%H%x1f%s",
        "--end-of-options",
        &range,
    ])?
    .complete()?;
    let mut commits = Vec::new();
    for line in log.lines().take(50) {
        let (commit, subject) = line.split_once('\u{1f}').ok_or("commit illisible")?;
        if !sha(commit) {
            return Err("commit Git non SHA-1".into());
        }
        commits.push(WorkspaceCommit {
            sha: commit.into(),
            subject: subject
                .chars()
                .filter(|c| !is_disallowed_control(*c))
                .take(200)
                .collect(),
        });
    }
    let status = read(&["status", "--porcelain=v1", "--untracked-files=normal"])?;
    compact::audit(git_dir, path)?;
    if !status.success() {
        return Err(format!("état Git illisible : {}", status.stderr));
    }
    if status.truncated && status.stdout.is_empty() {
        return Err("état Git tronqué sans fait utilisable".into());
    }
    let mut result = workspace.clone();
    result.state = WorkspaceState::Kept;
    result.head_commit = Some(head);
    result.branch_commit = Some(branch);
    result.head_on_branch = Some(symbolic.success() && symbolic.stdout.trim_end() == reference);
    result.commit_count = Some(count);
    result.commits = commits;
    result.truncated = count > 50;
    result.dirty = Some(!status.stdout.is_empty());
    Ok(result)
}

/// Conseil fourni au nouvel enfant dans sa carte native, sans autorité nouvelle.
pub(crate) fn compact_notice(cwd: &Path) -> Option<&'static str> {
    compact::is_compact(cwd).then_some("Worktree compact Git : les sources et petits fichiers sont extraits. Les gros fichiers restent dans Git ; leur absence initiale n’est pas une suppression. En lecture seule, lisez le contenu avec git show :chemin/du/fichier. Si votre mandat autorise cette écriture, depuis la racine de ce worktree, rendez disponible un fichier à la fois, avec son chemin exact (aucun motif), avec git checkout-index --ignore-skip-worktree-bits -- chemin/du/fichier. Cette commande extrait la version de l’index Git. Un chemin déjà présent, même identique, est conservé : ce refus est normal. Vérifiez s’il contient le fichier utile, un lien ou un dossier ; conservez ses modifications, n’ajoutez jamais --force et ne supprimez pas ce chemin pour contourner le refus. Ne désactivez pas le profil pour tout recopier, ne modifiez pas les drapeaux de l’index et ne créez pas de liens vers les données modifiables d’un autre travail. Les dépendances absentes suivent la préparation habituelle du projet.")
}
