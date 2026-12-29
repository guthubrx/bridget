//! Section privée des réglages d'instance. Les anciens éditeurs remplacent
//! settings.json en entier. Ils ne doivent pas pouvoir effacer ces choix.
use bridget_transport::fsutil::{effective_uid, read_bounded_regular, write_private_file_atomic};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

// Bornes du document de configuration et du dialogue JSON, jamais du travail.
const DOCUMENT_BYTES: u64 = 4 * 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const RECENT_CHANGES: usize = 100;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
enum Rule {
    WorkSeconds,
    QueueMessages,
}

impl Rule {
    fn factory(self) -> Choice {
        match self {
            Self::WorkSeconds | Self::QueueMessages => Choice::Off {},
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
enum Choice {
    Inherit {},
    Off {},
    Warn { value: u64 },
    Limit { value: u64 },
}

impl Choice {
    fn validate(self) -> Result<(), String> {
        if let Self::Limit { value } | Self::Warn { value } = self
            && !(1..=MAX_SAFE_INTEGER).contains(&value)
        {
            return Err("Indiquez un seuil entier positif représentable exactement. Pour retirer la limite, choisissez Désactiver.".into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(untagged, deny_unknown_fields)]
enum Scope {
    Work {
        project: String,
        agent: String,
        work: String,
    },
    Agent {
        project: String,
        agent: String,
    },
    Project {
        project: String,
    },
    Instance {},
}

impl Scope {
    fn validate(&self) -> Result<(), String> {
        if let Self::Work { work, .. } = self {
            bridget_core::router::validate_agent_id(work)
                .map_err(|_| "Sélectionnez un travail identifiable.")?;
        }
        if let Self::Work { agent, .. } | Self::Agent { agent, .. } = self {
            bridget_core::router::validate_agent_id(agent)?;
        }
        if let Self::Work { project, .. } | Self::Agent { project, .. } | Self::Project { project } =
            self
            && (project.len() != 64
                || !project
                    .bytes()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f')))
        {
            return Err("Vérifiez la liaison du projet avant de choisir cette portée.".into());
        }
        Ok(())
    }

    fn parent(&self) -> Option<Self> {
        match self {
            Self::Work { project, agent, .. } => Some(Self::Agent {
                project: project.clone(),
                agent: agent.clone(),
            }),
            Self::Agent { project, .. } => Some(Self::Project {
                project: project.clone(),
            }),
            Self::Project { .. } => Some(Self::Instance {}),
            Self::Instance {} => None,
        }
    }

    fn name(&self) -> &'static str {
        match self {
            Self::Instance {} => "instance",
            Self::Project { .. } => "project",
            Self::Agent { .. } => "agent",
            Self::Work { .. } => "work",
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    rule: Rule,
    scope: Scope,
    choice: Choice,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Change {
    revision: u64,
    at: i64,
    rule: Rule,
    scope: Scope,
    before: Choice,
    after: Choice,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Policy {
    version: u16,
    revision: u64,
    entries: Vec<Entry>,
    history: Vec<Change>,
}

const INVALID: &str = "Les limites enregistrées sont illisibles ou incompatibles. Contrôlez la version et le fichier de réglages avant toute modification.";
const STORAGE: &str = "Impossible de confirmer les limites enregistrées. Relisez la règle avant toute nouvelle modification.";

impl Policy {
    fn load(path: &Path) -> Result<Self, String> {
        match path.symlink_metadata() {
            Ok(meta)
                if meta.is_file()
                    && meta.uid() == effective_uid()
                    && meta.nlink() == 1
                    && meta.mode() & 0o077 == 0 => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Self {
                    version: 1,
                    revision: 0,
                    entries: vec![],
                    history: vec![],
                });
            }
            _ => return Err(INVALID.into()),
        }
        let raw = read_bounded_regular(path, DOCUMENT_BYTES).map_err(|_| INVALID)?;
        let policy: Self = serde_json::from_str(&raw).map_err(|_| INVALID)?;
        if policy.version != 1
            || policy.revision > MAX_SAFE_INTEGER
            || policy.history.len() as u64 != policy.revision.min(RECENT_CHANGES as u64)
        {
            return Err(INVALID.into());
        }
        // En remontant les changements, chaque valeur publiée doit expliquer
        // le réglage courant, puis celui de la révision précédente.
        let mut values = std::collections::BTreeMap::new();
        for entry in &policy.entries {
            entry.scope.validate()?;
            entry.choice.validate()?;
            if matches!(entry.choice, Choice::Inherit {})
                || values
                    .insert((&entry.scope, entry.rule), entry.choice)
                    .is_some()
            {
                return Err(INVALID.into());
            }
        }
        for (i, c) in policy.history.iter().rev().enumerate() {
            c.scope.validate()?;
            c.before.validate()?;
            c.after.validate()?;
            let key = (&c.scope, c.rule);
            if c.revision != policy.revision - i as u64
                || c.before == c.after
                || values.remove(&key).unwrap_or(Choice::Inherit {}) != c.after
            {
                return Err(INVALID.into());
            }
            if !matches!(c.before, Choice::Inherit {}) {
                values.insert(key, c.before);
            }
        }
        // Un historique complet commence avec toutes les valeurs héritées.
        // Après rotation, les réglages plus anciens restent légitimes.
        if policy.revision == policy.history.len() as u64 && !values.is_empty() {
            return Err(INVALID.into());
        }
        Ok(policy)
    }

    fn local(&self, scope: &Scope, rule: Rule) -> Choice {
        self.entries
            .iter()
            .find(|e| e.rule == rule && e.scope == *scope)
            .map_or(Choice::Inherit {}, |e| e.choice)
    }

    fn effective(&self, scope: &Scope, rule: Rule) -> (&'static str, Choice) {
        let choice = self.local(scope, rule);
        if matches!(choice, Choice::Inherit {}) {
            return match scope.parent() {
                Some(parent) => self.effective(&parent, rule),
                None => ("factory", rule.factory()),
            };
        }
        (scope.name(), choice)
    }

    fn view(&self, scope: &Scope, rule: Rule) -> Value {
        let (source, choice) = self.effective(scope, rule);
        let history: Vec<_> = self
            .history
            .iter()
            .filter(|c| c.rule == rule && c.scope == *scope)
            .collect();
        json!({"revision":self.revision,"scope":scope,"rule":rule,"local":self.local(scope,rule),
               "effective":{"source":source,"choice":choice},"history":history,
               "history_from":self.history.first().map(|c|c.revision)})
    }

    fn set(
        &mut self,
        scope: &Scope,
        rule: Rule,
        choice: Choice,
        save: bool,
    ) -> Result<bool, String> {
        let before = self.local(scope, rule);
        if before == choice {
            return Ok(false);
        }
        self.entries.retain(|e| e.rule != rule || e.scope != *scope);
        if !matches!(choice, Choice::Inherit {}) {
            self.entries.push(Entry {
                scope: scope.clone(),
                rule,
                choice,
            });
        }
        if save {
            if self.revision == MAX_SAFE_INTEGER {
                return Err(INVALID.into());
            }
            self.revision += 1;
            if self.history.len() == RECENT_CHANGES {
                self.history.remove(0);
            }
            self.history.push(Change {
                revision: self.revision,
                at: crate::wrapper::unix_now_secs(),
                rule,
                scope: scope.clone(),
                before,
                after: choice,
            });
        }
        Ok(true)
    }
}

fn document_path(settings: &Path) -> PathBuf {
    let mut name = settings.as_os_str().to_os_string();
    name.push(".limits");
    name.into()
}

struct DocumentLock(fs::File);

impl Drop for DocumentLock {
    fn drop(&mut self) {
        // Un processus lancé en parallèle peut encore détenir une copie du
        // descripteur jusqu'à exec. Libérer dès la fin de la transaction.
        let _ = self.0.unlock();
    }
}

fn lock_document(path: &Path) -> Result<DocumentLock, String> {
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or(STORAGE)?;
    if !dir.try_exists().map_err(|_| STORAGE)? {
        bridget_transport::fsutil::create_private_dir(dir).map_err(|_| STORAGE)?;
    }
    let meta = dir.symlink_metadata().map_err(|_| STORAGE)?;
    if !meta.is_dir() || meta.uid() != effective_uid() || meta.mode() & 0o077 != 0 {
        return Err("Vérifiez que le dossier de réglages est privé avant d’enregistrer.".into());
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .mode(0o600)
        .open(path.with_extension("limits.lock"))
        .map_err(|_| STORAGE)?;
    let meta = file.metadata().map_err(|_| STORAGE)?;
    if !meta.is_file()
        || meta.uid() != effective_uid()
        || meta.nlink() != 1
        || meta.mode() & 0o077 != 0
    {
        return Err(STORAGE.into());
    }
    file.try_lock().map_err(|error| match error {
        std::fs::TryLockError::WouldBlock => {
            "Une autre fenêtre modifie les limites. Actualisez la règle avant de réessayer."
        }
        std::fs::TryLockError::Error(_) => STORAGE,
    })?;
    Ok(DocumentLock(file))
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Operation {
    Read {},
    Preview { revision: u64, choice: Choice },
    Set { revision: u64, choice: Choice },
}

#[derive(Deserialize)]
struct Request {
    scope: Scope,
    rule: Rule,
    #[serde(flatten)]
    operation: Operation,
}

/// Le choix de la portée vient de la liaison contrôlée par le maître.
/// Le calcul et les validations sont les mêmes que dans la console privée.
pub(crate) fn consult(
    settings: &Path,
    project: &str,
    query: &bridget_transport::protocol::DesktopLimitsQuery,
) -> Result<Value, String> {
    use bridget_transport::protocol::{DesktopLimitRead, DesktopLimitTarget};
    let scope = match &query.target {
        DesktopLimitTarget::Instance {} => Scope::Instance {},
        DesktopLimitTarget::Project {} => Scope::Project {
            project: project.into(),
        },
        DesktopLimitTarget::Profile {
            address,
            work: None,
            ..
        } => Scope::Agent {
            project: project.into(),
            agent: address.clone(),
        },
        DesktopLimitTarget::Profile {
            address,
            work: Some(work),
            ..
        } => Scope::Work {
            project: project.into(),
            agent: address.clone(),
            work: work.clone(),
        },
    };
    let operation = match &query.operation {
        DesktopLimitRead::Read {} => Operation::Read {},
        DesktopLimitRead::Preview { revision, choice } => Operation::Preview {
            revision: *revision,
            choice: serde_json::from_value(choice.clone())
                .map_err(|_| "Vérifiez le seuil demandé.")?,
        },
    };
    let rule = serde_json::from_value(json!(query.rule))
        .map_err(|_| "Cette règle n’est pas disponible sur le service. Actualisez le Bureau.")?;
    resolve(
        settings,
        Request {
            rule,
            scope,
            operation,
        },
    )
}

/// Appel réservé aux parcours d'administration authentifiés. La portée désigne
/// la règle à consulter, elle ne prouve jamais l'identité de son auteur.
pub(crate) fn request(settings: &Path, mut body: Value) -> Result<Value, String> {
    if body
        .as_object_mut()
        .and_then(|v| v.remove("section"))
        .as_ref()
        .and_then(Value::as_str)
        != Some("limits")
    {
        return Err(INVALID.into());
    }
    resolve(
        settings,
        serde_json::from_value(body)
            .map_err(|_| "Vérifiez la règle, sa portée et la valeur choisie.")?,
    )
}

fn resolve(
    settings: &Path,
    Request {
        scope,
        rule,
        operation,
    }: Request,
) -> Result<Value, String> {
    scope.validate()?;
    let save = matches!(operation, Operation::Set { .. });
    let path = document_path(settings);
    let edit = match operation {
        Operation::Read {} => None,
        Operation::Preview { revision, choice } | Operation::Set { revision, choice } => {
            choice.validate()?;
            Some((revision, choice))
        }
    };
    let _guard = save.then(|| lock_document(&path)).transpose()?;
    let mut policy = Policy::load(&path)?;
    if let Some((revision, choice)) = edit {
        if revision != policy.revision {
            return Err("La révision a changé. Actualisez les limites et vérifiez votre choix avant d’enregistrer.".into());
        }
        if policy.set(&scope, rule, choice, save)? && save {
            let bytes = serde_json::to_vec(&policy).map_err(|_| STORAGE)?;
            if bytes.len() as u64 > DOCUMENT_BYTES {
                return Err(
                    "Le document de réglages est plein. Aucun changement enregistré.".into(),
                );
            }
            write_private_file_atomic(&path, &bytes).map_err(|_| STORAGE)?;
            policy = Policy::load(&path)?;
        }
    }
    Ok(policy.view(&scope, rule))
}

// Résoudre hors du verrou de remise. Le moteur ne garde que les durées,
// sans l'historique et sans les autres rubriques du document de gestion.
pub(crate) struct WorkRules {
    pub(crate) observed: std::time::Instant,
    values: Result<(u64, std::collections::BTreeMap<Scope, Choice>), String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WorkRule {
    revision: u64,
    source: String,
    choice: Choice,
}

impl WorkRules {
    pub(crate) fn load(path: Result<PathBuf, String>) -> Self {
        let observed = std::time::Instant::now();
        let values = path
            .and_then(|path| Policy::load(&document_path(&path)))
            .map(|policy| {
                let entries = policy
                    .entries
                    .into_iter()
                    .filter(|entry| entry.rule == Rule::WorkSeconds)
                    .map(|entry| (entry.scope, entry.choice))
                    .collect();
                (policy.revision, entries)
            });
        Self { observed, values }
    }

    pub(crate) fn for_project(&self, project: Option<String>) -> Result<Option<WorkRule>, String> {
        self.for_scope(project.map_or(Scope::Instance {}, |project| Scope::Project { project }))
    }

    pub(crate) fn for_work(
        &self,
        (project, agent, work): (String, &str, &str),
    ) -> Result<Option<WorkRule>, String> {
        self.for_scope(Scope::Work {
            project,
            agent: agent.into(),
            work: work.into(),
        })
    }

    fn for_scope(&self, mut scope: Scope) -> Result<Option<WorkRule>, String> {
        let (revision, values) = self
            .values
            .as_ref()
            .map_err(|_| "work_limits_unavailable")?;
        loop {
            if let Some(&choice) = values.get(&scope) {
                return Ok(Some(WorkRule {
                    revision: *revision,
                    source: scope.name().into(),
                    choice,
                }));
            }
            let Some(parent) = scope.parent() else {
                return Ok(None);
            };
            scope = parent;
        }
    }
}

impl WorkRule {
    pub(crate) fn constrain(&self, seconds: i64) -> i64 {
        match self.choice {
            Choice::Limit { value } => seconds.min(value as i64),
            _ => seconds,
        }
    }

    pub(crate) fn view(&self, elapsed: Option<i64>) -> Value {
        let mut value = json!(self);
        if let Choice::Warn { value: threshold } = self.choice
            && elapsed.is_some_and(|secs| secs >= threshold as i64)
        {
            value["warning"] =
                json!("La durée choisie pour l’avertissement est atteinte. Le travail continue.");
        }
        value
    }
}

#[cfg(test)]
#[path = "limits_tests.rs"]
mod tests;
