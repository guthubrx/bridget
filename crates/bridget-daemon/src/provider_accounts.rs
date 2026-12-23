//! Comptes isolés : une connexion du registre, aucun coffre de credentials.
//! La CLI humaine applique un aperçu lié au SHA du registre. Les mutations
//! partagent le verrou du préparateur de projets et conservent leur sauvegarde.
use crate::cli_table::table_println as println;
use crate::registry::AgentRegistry;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

type Result<T> = std::result::Result<T, &'static str>;
const MAX_ACCOUNTS: usize = 32;
const MAX_BACKUPS: usize = 32;

struct Change {
    next: Value,
    view: Value,
    create: Option<PathBuf>,
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn label(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 48
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b))
        && id.as_bytes()[0].is_ascii_alphanumeric()
}
fn account_root(registry: &Path, id: &str) -> Result<PathBuf> {
    if !label(id) {
        return Err("account_id_invalid");
    }
    Ok(registry
        .parent()
        .ok_or("account_registry_unsafe")?
        .join("provider-accounts")
        .join(id))
}

/// O(connexions + octets du registre), borné par les limites du registre.
/// Aucun fichier d'authentification n'est lu, pas même pour annoncer un login.
fn prepare_change(
    raw: &str,
    path: &Path,
    scope: &str,
    action: &str,
    id: &str,
    from: Option<&str>,
) -> Result<Change> {
    let registry = AgentRegistry::from_json(raw, path).map_err(|_| "account_registry_invalid")?;
    let policy = registry
        .routing_policy()
        .ok_or("account_routing_unavailable")?;
    let mut next: Value = serde_json::from_str(raw).map_err(|_| "account_registry_invalid")?;
    let connection_id = format!("account-{id}");
    let root = account_root(path, id)?;
    let current = policy
        .connections
        .iter()
        .find(|c| c.connection_id == connection_id);
    if action == "prepare" {
        if current.is_some() {
            return Err("account_already_prepared");
        }
        if next["agents"]
            .as_object()
            .into_iter()
            .flat_map(|agents| agents.keys())
            .filter(|id| id.starts_with("account-"))
            .count()
            >= MAX_ACCOUNTS
        {
            return Err("account_limit");
        }
        let source = policy
            .connections
            .iter()
            .find(|c| Some(c.connection_id.as_str()) == from)
            .ok_or("account_source_unknown")?;
        if source.machine_id != scope && source.machine_id != "local" {
            return Err("account_remote_prepare_required");
        }
        let mut definition = registry
            .get(&source.agent_type)
            .map_err(|_| "account_source_unknown")?
            .clone();
        if !safe_template(&definition, &source.engine) {
            return Err("account_template_needs_review");
        }
        let variable = match (source.engine.as_str(), definition.protocol.as_str()) {
            ("codex", "codex_app_server") => "CODEX_HOME",
            ("claude", "claude_stream_json") => "CLAUDE_CONFIG_DIR",
            ("antigravity", "acp") => "GEMINI_DIR",
            _ => return Err("account_adapter_unavailable"),
        };
        if root.exists() || root.symlink_metadata().is_ok() {
            return Err("account_directory_unregistered");
        }
        let profile = root.join(&source.engine);
        const AUTH_SELECTION: &[&str] = &[
            "OPENAI_BASE_URL",
            "ANTHROPIC_BASE_URL",
            "ANTHROPIC_BEDROCK_BASE_URL",
            "ANTHROPIC_VERTEX_BASE_URL",
            "OPENAI_API_KEY",
            "CODEX_API_KEY",
            "OPENAI_ACCESS_TOKEN",
            "OPENAI_IDENTITY_TOKEN_FILE",
            "OPENAI_FEDERATION_RULE_ID",
            "OPENAI_ORGANIZATION_ID",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "CLAUDE_CODE_OAUTH_TOKEN",
            "ANTHROPIC_PROFILE",
            "ANTHROPIC_FEDERATION_RULE_ID",
            "ANTHROPIC_ORGANIZATION_ID",
            "ANTHROPIC_IDENTITY_TOKEN_FILE",
            "ANTHROPIC_CONFIG_DIR",
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_USE_VERTEX",
            "CLAUDE_CODE_USE_FOUNDRY",
            "GEMINI_API_KEY",
            "GOOGLE_API_KEY",
            "AGY_ADC_AUTH",
        ];
        definition
            .pass_env
            .retain(|v| v != variable && !AUTH_SELECTION.contains(&v.as_str()));
        definition.capabilities.account_profiles = true;
        if source.engine == "codex" {
            definition.codex_home = Some(profile.to_string_lossy().into_owned());
            for name in ["OPENAI_API_KEY", "CODEX_API_KEY"] {
                if !definition.forbidden_env.iter().any(|v| v == name) {
                    definition.forbidden_env.push(name.into());
                }
            }
        } else if source.engine == "antigravity" {
            definition.antigravity_home = Some(profile.to_string_lossy().into_owned());
            for name in ["GEMINI_API_KEY", "GOOGLE_API_KEY", "AGY_ADC_AUTH"] {
                if !definition.forbidden_env.iter().any(|v| v == name) {
                    definition.forbidden_env.push(name.into());
                }
            }
        } else {
            definition.claude_config_dir = Some(profile.to_string_lossy().into_owned());
        }
        let mut connection = source.clone();
        connection.connection_id = connection_id.clone();
        connection.agent_type = connection_id.clone();
        connection.display_name = Some(id.into());
        connection.enabled = false;
        let mut models = policy
            .model_catalog
            .get(&source.connection_id)
            .cloned()
            .unwrap_or_default();
        for model in &mut models {
            model.provenance = crate::registry::RoutingModelProvenance::Declared;
            model.observed_at = None;
        }
        next.as_object_mut()
            .ok_or("account_registry_invalid")?
            .entry("agents")
            .or_insert_with(|| json!({}));
        next["agents"]
            .as_object_mut()
            .ok_or("account_registry_invalid")?
            .insert(
                connection_id.clone(),
                serde_json::to_value(&definition).map_err(|_| "account_registry_invalid")?,
            );
        next["routing_policy"]["connections"]
            .as_array_mut()
            .ok_or("account_registry_invalid")?
            .push(serde_json::to_value(&connection).map_err(|_| "account_registry_invalid")?);
        next["routing_policy"]["model_catalog"]
            .as_object_mut()
            .ok_or("account_registry_invalid")?
            .insert(
                connection_id.clone(),
                serde_json::to_value(&models).map_err(|_| "account_registry_invalid")?,
            );
        advance(&mut next)?;
        catalogue_has_room(&next)?;
        validate_next(&next, path)?;
        let profile_str = profile.to_string_lossy().into_owned();
        let login_args: Vec<String> = if source.engine == "codex" {
            vec!["login".into(), "--device-auth".into()]
        } else if source.engine == "antigravity" {
            vec![
                "acp".into(),
                "--gemini-dir".into(),
                profile_str.clone(),
                "--app-data-dir".into(),
                "antigravity-bridget".into(),
                "--login".into(),
            ]
        } else {
            vec!["auth".into(), "login".into()]
        };
        let mut login_environment = if source.engine == "antigravity" {
            json!({})
        } else {
            json!({(variable):profile})
        };
        if source.engine == "claude" {
            login_environment["ANTHROPIC_CONFIG_DIR"] = json!(profile.join("anthropic"));
        }
        return Ok(Change {
            next,
            create: Some(profile.clone()),
            view: json!({
                "action":action,"connection_id":connection_id,"machine_id":source.machine_id,
                "engine":source.engine,"account_directory":profile,"enabled":false,"auth":"not_verified",
                "login":{"program":definition.command,"args":login_args,"environment":login_environment,
                    "clear_environment":AUTH_SELECTION},
                "login_scope":match source.engine.as_str() {
                    "claude" => "claude_and_anthropic_isolated",
                    "antigravity" => "antigravity_gemini_dir_isolated",
                    _ => "native_codex_profile",
                },
                "next_action":match source.engine.as_str() {
                    "claude" => "Connecter le compte voulu avec la commande et les deux dossiers indiqués, puis activer cette connexion avec accounts enable. CLAUDE_CONFIG_DIR isole Claude et ANTHROPIC_CONFIG_DIR isole aussi les profils Console. Ne pas lancer la connexion sans cet environnement. Aucun login ni changement du compte principal n'a été lancé.",
                    "antigravity" => "Connecter le compte Google voulu avec agy acp --gemini-dir <dossier> --app-data-dir antigravity-bridget --login (ou bridget accounts login), puis activer cette connexion avec accounts enable. Aucun login ni changement du compte principal n'a été lancé.",
                    _ => "Effectuer la connexion officielle Codex avec la commande et l'environnement indiqués. Vérifier le compte choisi, puis activer cette connexion avec accounts enable. Aucun login ni changement du compte principal n'a été lancé.",
                }
            }),
        });
    }
    let connection = current.ok_or("account_unknown")?;
    if connection.machine_id != scope && connection.machine_id != "local" {
        return Err("account_remote_prepare_required");
    }
    let definition = registry
        .get(&connection.agent_type)
        .map_err(|_| "account_unknown")?;
    let profile = match connection.engine.as_str() {
        "codex" => definition.codex_home.as_deref(),
        "claude" => definition.claude_config_dir.as_deref(),
        "antigravity" => definition.antigravity_home.as_deref(),
        _ => None,
    }
    .ok_or("account_not_managed")?;
    if Path::new(profile) != root.join(&connection.engine) || connection.agent_type != connection_id
    {
        return Err("account_not_managed");
    }
    if action == "enable" {
        crate::lifecycle::validate_provider_profile_directory(profile, &connection.engine)
            .map_err(|_| "account_directory_unavailable")?;
    }
    let rows = next["routing_policy"]["connections"]
        .as_array_mut()
        .ok_or("account_registry_invalid")?;
    if action == "remove" {
        if policy.connections.iter().any(|other| {
            other.connection_id != connection_id && other.agent_type == connection.agent_type
        }) {
            return Err("account_profile_shared");
        }
        rows.retain(|row| row["connection_id"] != connection_id);
        next["routing_policy"]["model_catalog"]
            .as_object_mut()
            .ok_or("account_registry_invalid")?
            .remove(&connection_id);
        // Les tâches gardent leur définition figée. Le registre courant ne
        // propose plus cet alias, y compris au lancement direct.
        next["agents"]
            .as_object_mut()
            .ok_or("account_registry_invalid")?
            .remove(&connection.agent_type);
    } else if action == "enable" || action == "disable" {
        rows.iter_mut()
            .find(|row| row["connection_id"] == connection_id)
            .ok_or("account_unknown")?["enabled"] = json!(action == "enable");
    } else {
        return Err("account_arguments_invalid");
    }
    advance(&mut next)?;
    validate_next(&next, path)?;
    Ok(Change {
        next,
        create: None,
        view: json!({
            "action":action,"connection_id":connection_id,"machine_id":connection.machine_id,
            "auth":"not_verified","files":"preserved","existing_tasks":"unchanged",
            "next_action":if action=="remove" {
                "La connexion disparaît du catalogue courant ; ses anciens faits ne donnent plus un droit d'admission. Conserver le dossier et les tâches déjà admises. Publier la même déclaration aux composants concernés avant de considérer le retrait distribué comme terminé."
            } else { "Relire le catalogue courant. Ce réglage ne prouve ni la connexion au compte ni l'accès à un modèle. Les missions déjà admises conservent leur propre état." }
        }),
    })
}

/// Ne jamais copier une map de réglages libres ou un argument de secret depuis
/// le compte principal. Le profil conserve ses restrictions ou refuse en bloc.
fn safe_template(definition: &crate::registry::AgentDefinition, engine: &str) -> bool {
    let expected_bin = match engine {
        "antigravity" => "agy",
        other => other,
    };
    if Path::new(&definition.command)
        .file_name()
        .and_then(|s| s.to_str())
        != Some(expected_bin)
    {
        return false;
    }
    let mut args = definition.args.iter().map(String::as_str);
    while let Some(arg) = args.next() {
        match (engine, arg) {
            ("antigravity", "acp" | "--dangerously-skip-permissions" | "--sandbox") => {}
            ("antigravity", "--model" | "--effort") => {
                if !args.next().is_some_and(|v| {
                    !v.is_empty() && v.len() <= 128 && !v.chars().any(char::is_control)
                }) {
                    return false;
                }
            }
            ("codex", "app-server" | "--dangerously-bypass-approvals-and-sandbox") => {}
            ("codex", "-c" | "--config") => {
                let Some((key, value)) = args.next().and_then(|s| s.split_once('=')) else {
                    return false;
                };
                if !matches!(
                    key.trim(),
                    "model"
                        | "model_reasoning_effort"
                        | "sandbox_mode"
                        | "approval_policy"
                        | "approvals_reviewer"
                ) || value.len() > 256
                    || value.chars().any(char::is_control)
                {
                    return false;
                }
                // Ces seules valeurs ne transportent ni table libre ni contenu
                // d'un fichier de profil. Les réglages de droits sont conservés.
                if !(value.trim().starts_with('"')
                    && serde_json::from_str::<String>(value.trim()).is_ok())
                {
                    return false;
                }
            }
            ("codex", "--sandbox" | "--ask-for-approval") => {
                if !args.next().is_some_and(|value| {
                    matches!(
                        value,
                        "read-only"
                            | "workspace-write"
                            | "danger-full-access"
                            | "never"
                            | "on-request"
                            | "on-failure"
                            | "untrusted"
                    )
                }) {
                    return false;
                }
            }
            (
                "claude",
                "--verbose"
                | "--strict-mcp-config"
                | "--dangerously-skip-permissions"
                | "--allow-dangerously-skip-permissions"
                | "--no-session-persistence",
            ) => {}
            ("claude", "--permission-mode") => {
                if !args.next().is_some_and(|value| {
                    matches!(
                        value,
                        "default" | "acceptEdits" | "plan" | "bypassPermissions" | "dontAsk"
                    )
                }) {
                    return false;
                }
            }
            ("claude", "--output-format") => {
                if !args
                    .next()
                    .is_some_and(|value| matches!(value, "text" | "json" | "stream-json"))
                {
                    return false;
                }
            }
            (_, "--model" | "-m") => {
                if !args
                    .next()
                    .is_some_and(|value| definition.capabilities.models.contains_key(value))
                {
                    return false;
                }
            }
            _ => return false,
        }
    }
    true
}

fn advance(value: &mut Value) -> Result<()> {
    let revision = value["routing_policy"]["revision"]
        .as_u64()
        .ok_or("account_registry_invalid")?;
    value["routing_policy"]["revision"] = json!(
        revision
            .checked_add(1)
            .ok_or("account_revision_exhausted")?
    );
    Ok(())
}
/// Avant d'ajouter un compte seulement : un retrait ou une bascule reste possible
/// même si la liste dépasse la borne d'écriture.
fn catalogue_has_room(value: &Value) -> Result<()> {
    if crate::registry::catalogue_rows(value) > crate::registry::MAX_CATALOGUE_ROWS_WRITTEN {
        return Err("account_registry_full");
    }
    Ok(())
}

fn validate_next(value: &Value, path: &Path) -> Result<()> {
    AgentRegistry::from_json(&value.to_string(), path)
        .map(|_| ())
        .map_err(|error| {
            // Seul motif que l'appelant peut résoudre : le nommer.
            if error.contains("candidate_limit") {
                "account_registry_full"
            } else {
                "account_registry_invalid"
            }
        })
}

fn private_dir(path: &Path) -> Result<()> {
    if path.symlink_metadata().is_err() {
        fs::DirBuilder::new()
            .mode(0o700)
            .create(path)
            .map_err(|_| "account_directory_unavailable")?;
    }
    crate::lifecycle::validate_provider_profile_directory(&path.to_string_lossy(), "fournisseur")
        .map_err(|_| "account_directory_unavailable")
}

/// Une écriture humaine, sauvegarde préalable, même verrou que prepare-project.
/// Un éditeur extérieur doit respecter ce verrou ; le CAS refuse toute version
/// déjà divergente. Il ne prétend pas verrouiller les outils étrangers.
fn apply(
    path: &Path,
    expected: &str,
    action: &str,
    id: &str,
    from: Option<&str>,
    scope: &str,
) -> Result<Value> {
    let parent = path.parent().ok_or("account_registry_unsafe")?;
    private_dir(parent)?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(parent.join("project-preparation.lock"))
        .map_err(|_| "account_registry_lock_unavailable")?;
    let m = lock
        .metadata()
        .map_err(|_| "account_registry_lock_unavailable")?;
    if !m.is_file()
        || m.nlink() != 1
        || m.uid() != bridget_transport::fsutil::effective_uid()
        || m.mode() & 0o077 != 0
    {
        return Err("account_registry_lock_unavailable");
    }
    // Attente bornée : une préparation brève ou un fork→exec voisin qui hérite
    // un instant du descripteur ne doit pas refuser l'opération. Au-delà, le
    // refus reste explicite. O(5 s / 20 ms) tentatives au plus.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    // SAFETY: les pointeurs passés à flock désignent des variables locales valides pendant l'appel.
    while unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        if std::io::Error::last_os_error().raw_os_error() != Some(libc::EWOULDBLOCK)
            || std::time::Instant::now() >= deadline
        {
            return Err("account_registry_busy");
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let original =
        crate::registry::read_private_registry(path).map_err(|_| "account_registry_unsafe")?;
    if digest(original.as_bytes()) != expected {
        return Err("account_registry_changed");
    }
    let change = prepare_change(&original, path, scope, action, id, from)?;
    let backups = parent.join("account-registry-backups");
    private_dir(&backups)?;
    let count = fs::read_dir(&backups)
        .map_err(|_| "account_backup_unavailable")?
        .count();
    let backup = backups.join(format!("{expected}.json"));
    if backup.symlink_metadata().is_ok() {
        let saved = crate::registry::read_private_registry(&backup)
            .map_err(|_| "account_backup_unavailable")?;
        if saved != original {
            return Err("account_backup_unavailable");
        }
    } else {
        if count >= MAX_BACKUPS {
            return Err("account_backup_capacity");
        }
        write_new(&backup, original.as_bytes())?;
    }
    File::open(&backups)
        .and_then(|f| f.sync_all())
        .map_err(|_| "account_backup_unavailable")?;
    if let Some(profile) = &change.create {
        let accounts = parent.join("provider-accounts");
        private_dir(&accounts)?;
        let root = profile.parent().ok_or("account_directory_unavailable")?;
        if root.symlink_metadata().is_ok() {
            return Err("account_directory_unregistered");
        }
        private_dir(root)?;
        private_dir(profile)?;
        if change.view["engine"] == "claude" {
            private_dir(&profile.join("anthropic"))?;
        }
        File::open(profile)
            .and_then(|f| f.sync_all())
            .map_err(|_| "account_directory_unavailable")?;
        File::open(root)
            .and_then(|f| f.sync_all())
            .map_err(|_| "account_directory_unavailable")?;
        File::open(&accounts)
            .and_then(|f| f.sync_all())
            .map_err(|_| "account_directory_unavailable")?;
    }
    let temporary = parent.join(format!(".accounts-{}.tmp", uuid::Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(&change.next).map_err(|_| "account_registry_invalid")?;
    write_new(&temporary, &bytes)?;
    let current =
        crate::registry::read_private_registry(path).map_err(|_| "account_registry_unsafe")?;
    if current != original {
        return Err("account_registry_changed");
    }
    fs::rename(&temporary, path).map_err(|_| "account_registry_publish_failed")?;
    File::open(parent)
        .and_then(|f| f.sync_all())
        .map_err(|_| "account_registry_publish_unconfirmed")?;
    let mut view = change.view;
    view["status"] = json!("applied_local");
    view["registry_sha256"] = json!(digest(&bytes));
    view["backup"] = json!(backup);
    view["fleet_publication"] = json!("not_attested");
    Ok(view)
}
fn write_new(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)
        .map_err(|_| "account_private_write_failed")?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|_| "account_private_write_failed")
}

pub(crate) fn run(args: &[String]) {
    if matches!(
        args.first().map(String::as_str),
        Some("status" | "login" | "ui")
    ) {
        crate::accounts_connect::run(args);
        return;
    }
    if matches!(
        args.first().map(String::as_str),
        Some(
            "switch"
                | "prepare-slot"
                | "remove-slot"
                | "arbitrage-get"
                | "arbitrage-set"
                | "tier-set"
                | "model-stats"
                | "profile-set"
                | "vault-list"
                | "vault-save"
                | "vault-switch"
        )
    ) {
        match execute_fleet_subcommand(args) {
            Ok(view) => println!("{view}"),
            Err(error) => {
                let mut view = json!({"status":"refused","code":"account_fleet_operation_failed","detail":error});
                if args.first().is_some_and(|sub| sub == "remove-slot") {
                    view["next_action"] = json!(guidance(&error));
                }
                println!("{view}");
                crate::cli_table::exit(1);
            }
        }
        return;
    }
    match execute(args) {
        Ok(view) => println!("{view}"),
        Err(code) => {
            println!(
                "{}",
                json!({"status":"refused","code":code,"scope":"this_account_operation",
                "next_action": guidance(code),"other_work":"Les autres travaux autorisés suivent leur propre état."})
            );
            crate::cli_table::exit(1);
        }
    }
}
fn guidance(code: &str) -> &'static str {
    match code {
        "account_profile_in_use" => {
            "Ce profil contient une connexion ou des conversations. Il n'a pas été retiré. Déconnectez-le d'abord et vérifiez avec son propriétaire que ses conversations ne servent plus."
        }
        "account_still_referenced" => {
            "Une règle de choix des comptes nomme encore ce profil. Il n'a pas été retiré. Modifiez d'abord cette règle avec l'utilisateur."
        }
        "account_registry_full" => {
            "La liste des modèles de tous les comptes a atteint sa limite de 1024. Ce compte n'a pas été ajouté ; les autres continuent. Demander à l'utilisateur quels comptes inutilisés retirer (accounts list, puis accounts remove), puis recommencer. Un compte déjà connecté ailleurs garde le même quota."
        }
        "account_registry_changed" => {
            "Relire l'aperçu du même compte. Le registre a changé ; aucune publication n'est autorisée avec l'ancien SHA. Conserver tout dossier ou fichier déjà préparé."
        }
        "account_profile_shared" => {
            "Cette définition sert encore une autre connexion. Demander au propriétaire quelles connexions retirer ensemble ; aucune définition ou donnée n'a été supprimée."
        }
        "account_template_needs_review" => {
            "Choisir une connexion utilisant directement le programme officiel, ou faire préparer un profil propre par son responsable. Bridget ne copie pas les réglages libres d'un lanceur ni un secret du compte principal."
        }
        "account_remote_prepare_required" => {
            "Préparer ce compte sur la machine déclarée par sa connexion, dans son registre worker. Aucun dossier du serveur n'a été créé sur cet ordinateur."
        }
        "account_directory_unregistered" => {
            "Conserver ce dossier. Une préparation antérieure ou un autre compte peut l'utiliser ; demander au responsable de vérifier sa provenance et les tâches concernées avant de choisir une suite."
        }
        "account_human_terminal_required" => {
            "L'application du changement appartient à l'utilisateur dans son terminal. L'aperçu reste lisible sans appliquer ni lancer de connexion."
        }
        "account_backup_capacity" => {
            "Faire examiner les sauvegardes de ce registre par son propriétaire avant une nouvelle modification. Aucun historique n'a été supprimé automatiquement."
        }
        "account_registry_publish_unconfirmed" => {
            "Relire le registre et le catalogue avant toute autre action. Le changement a été renommé mais sa durabilité finale n'est pas confirmée ; ne pas recréer le compte ni lancer une mission pour le tester."
        }
        "account_already_prepared" => {
            "Ce nom désigne déjà une connexion. Lire accounts list et son état au lieu de préparer un doublon."
        }
        "account_arguments_invalid" => {
            "Utiliser accounts list, ou accounts prepare --from CONNEXION --id NOM. Pour appliquer l'aperçu : reprendre son SHA avec --expected SHA --apply. enable, disable et remove utilisent --id NOM. --registry CHEMIN choisit un registre privé local."
        }
        _ => {
            "Conserver la connexion et ses données. Faire vérifier ce code sur le registre et le profil locaux par le responsable ; ne pas modifier le compte principal, les droits ou le programme pour forcer l'opération."
        }
    }
}
fn execute(args: &[String]) -> Result<Value> {
    let action = args
        .first()
        .map(String::as_str)
        .ok_or("account_arguments_invalid")?;
    let mut registry_path =
        crate::registry::config_path().map_err(|_| "account_registry_unsafe")?;
    let mut id = None;
    let mut from = None;
    let mut expected = None;
    let mut commit = false;
    let mut index = 1;
    while index < args.len() {
        match args[index].as_str() {
            "--apply" => {
                if commit {
                    return Err("account_arguments_invalid");
                };
                commit = true;
                index += 1;
            }
            "--json" => {
                index += 1;
            }
            key @ ("--registry" | "--id" | "--from" | "--expected") => {
                let value = args
                    .get(index + 1)
                    .ok_or("account_arguments_invalid")?
                    .clone();
                match key {
                    "--registry" => registry_path = PathBuf::from(value),
                    "--id" => id = Some(value),
                    "--from" => from = Some(value),
                    _ => expected = Some(value),
                }
                index += 2;
            }
            _ => return Err("account_arguments_invalid"),
        }
    }
    if !registry_path.is_absolute()
        || registry_path
            .components()
            .any(|p| matches!(p, std::path::Component::ParentDir))
    {
        return Err("account_registry_unsafe");
    }
    let raw = crate::registry::read_private_registry(&registry_path)
        .map_err(|_| "account_registry_unsafe")?;
    let registry =
        AgentRegistry::from_json(&raw, &registry_path).map_err(|_| "account_registry_invalid")?;
    let scope = crate::client_compatibility::machine_scope(
        &registry,
        &registry_path,
        &crate::build_info::local_host(),
    )
    .map_err(|_| "account_machine_scope_unavailable")?;
    if action == "list" {
        if commit || id.is_some() || from.is_some() || expected.is_some() {
            return Err("account_arguments_invalid");
        }
        let policy = registry
            .routing_policy()
            .ok_or("account_routing_unavailable")?;
        let accounts:Vec<_>=policy.connections.iter().filter(|c|c.machine_id==scope||c.machine_id=="local")
            .map(|c|json!({"connection_id":c.connection_id,"engine":c.engine,"machine_id":c.machine_id,
                "enabled":c.enabled,"auth":"not_verified","managed":c.connection_id.starts_with("account-")})).collect();
        return Ok(
            json!({"status":"read","machine_id":scope,"accounts":accounts,"registry_sha256":digest(raw.as_bytes())}),
        );
    }
    let id = id.ok_or("account_arguments_invalid")?;
    if !matches!(action, "prepare" | "enable" | "disable" | "remove")
        || (action != "prepare" && from.is_some())
    {
        return Err("account_arguments_invalid");
    }
    if commit {
        if !crate::cli::require_interactive_terminal("accounts") {
            return Err("account_human_terminal_required");
        }
        let expected = expected.ok_or("account_arguments_invalid")?;
        if expected.len() != 64 || !expected.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("account_arguments_invalid");
        }
        apply(
            &registry_path,
            &expected,
            action,
            &id,
            from.as_deref(),
            &scope,
        )
    } else {
        if expected.is_some() {
            return Err("account_arguments_invalid");
        }
        let change = prepare_change(&raw, &registry_path, &scope, action, &id, from.as_deref())?;
        let mut view = change.view;
        view["status"] = json!("preview");
        view["expected"] = json!(digest(raw.as_bytes()));
        view["files_created"] = json!(false);
        view["provider_started"] = json!(false);
        Ok(view)
    }
}

pub(crate) fn guidance_message(code: &str) -> &'static str {
    guidance(code)
}

pub(crate) fn preview_toggle_from_ui(
    registry_path: &Path,
    action: &str,
    id: &str,
) -> Result<Value> {
    if !matches!(action, "enable" | "disable") {
        return Err("account_arguments_invalid");
    }
    if !registry_path.is_absolute()
        || registry_path
            .components()
            .any(|p| matches!(p, std::path::Component::ParentDir))
    {
        return Err("account_registry_unsafe");
    }
    let raw = crate::registry::read_private_registry(registry_path)
        .map_err(|_| "account_registry_unsafe")?;
    let registry =
        AgentRegistry::from_json(&raw, registry_path).map_err(|_| "account_registry_invalid")?;
    let scope = crate::client_compatibility::machine_scope(
        &registry,
        registry_path,
        &crate::build_info::local_host(),
    )
    .map_err(|_| "account_machine_scope_unavailable")?;
    let change = prepare_change(&raw, registry_path, &scope, action, id, None)?;
    let mut view = change.view;
    view["status"] = json!("preview");
    view["expected"] = json!(digest(raw.as_bytes()));
    view["files_created"] = json!(false);
    view["provider_started"] = json!(false);
    Ok(view)
}

pub(crate) fn apply_toggle_from_ui(
    registry_path: &Path,
    expected: &str,
    action: &str,
    id: &str,
) -> Result<Value> {
    if !matches!(action, "enable" | "disable") {
        return Err("account_arguments_invalid");
    }
    if expected.len() != 64 || !expected.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("account_arguments_invalid");
    }
    if !registry_path.is_absolute()
        || registry_path
            .components()
            .any(|p| matches!(p, std::path::Component::ParentDir))
    {
        return Err("account_registry_unsafe");
    }
    let raw = crate::registry::read_private_registry(registry_path)
        .map_err(|_| "account_registry_unsafe")?;
    let registry =
        AgentRegistry::from_json(&raw, registry_path).map_err(|_| "account_registry_invalid")?;
    let scope = crate::client_compatibility::machine_scope(
        &registry,
        registry_path,
        &crate::build_info::local_host(),
    )
    .map_err(|_| "account_machine_scope_unavailable")?;
    let mut view = apply(registry_path, expected, action, id, None, &scope)?;
    // Relecture effective depuis le disque après renommage atomique.
    let reread = crate::registry::read_private_registry(registry_path)
        .map_err(|_| "account_registry_publish_unconfirmed")?;
    let reread_reg = AgentRegistry::from_json(&reread, registry_path)
        .map_err(|_| "account_registry_publish_unconfirmed")?;
    let conn_id = format!("account-{id}");
    let readback_enabled = reread_reg
        .routing_policy()
        .and_then(|p| p.connections.iter().find(|c| c.connection_id == conn_id))
        .map(|c| c.enabled)
        .ok_or("account_registry_publish_unconfirmed")?;
    view["readback_enabled"] = json!(readback_enabled);
    view["registry_sha256"] = json!(digest(reread.as_bytes()));
    view["fields_touched"] = json!([
        "routing_policy.connections[].enabled",
        "routing_policy.revision"
    ]);
    Ok(view)
}

fn is_glm_connection(conn_id: &str, agent_type: &str) -> bool {
    conn_id.to_ascii_lowercase().contains("glm") || agent_type.to_ascii_lowercase().contains("glm")
}

fn acquire_registry_lock(parent: &Path) -> std::result::Result<File, String> {
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        // Verrou commun à tous les écrivains du registre.
        .open(parent.join("project-preparation.lock"))
        .map_err(|_| "account_registry_lock_unavailable".to_string())?;
    let m = lock
        .metadata()
        .map_err(|_| "account_registry_lock_unavailable".to_string())?;
    if !m.is_file()
        || m.uid() != bridget_transport::fsutil::effective_uid()
        || m.mode() & 0o077 != 0
    {
        return Err("account_registry_lock_unavailable".to_string());
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    // SAFETY: descripteur ouvert et valide pendant l'appel flock.
    while unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        if std::io::Error::last_os_error().raw_os_error() != Some(libc::EWOULDBLOCK)
            || std::time::Instant::now() >= deadline
        {
            return Err("account_registry_busy".to_string());
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    Ok(lock)
}

fn save_rolling_backup(parent: &Path, original: &str) -> std::result::Result<PathBuf, String> {
    let backups = parent.join("account-registry-backups");
    private_dir(&backups).map_err(str::to_string)?;
    let sha = digest(original.as_bytes());
    let backup = backups.join(format!("{sha}.json"));
    if !backup.exists() {
        let mut entries: Vec<(std::time::SystemTime, PathBuf)> = fs::read_dir(&backups)
            .map_err(|_| "account_backup_unavailable".to_string())?
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                if p.extension().is_some_and(|x| x == "json") {
                    let mt = e
                        .metadata()
                        .and_then(|m| m.modified())
                        .unwrap_or(std::time::UNIX_EPOCH);
                    Some((mt, p))
                } else {
                    None
                }
            })
            .collect();
        if entries.len() >= MAX_BACKUPS {
            entries.sort_by_key(|(mt, _)| *mt);
            for (_, old) in entries.into_iter().take(4) {
                let _ = fs::remove_file(old);
            }
        }
        write_new(&backup, original.as_bytes()).map_err(str::to_string)?;
    }
    Ok(backup)
}

/// Bascule atomiquement `routing_policy.connections[].enabled` pour un fournisseur
/// sur tout ou partie des machines déclarées dans le registre (Spec 321 Lot 1).
/// - `enable_all = true` : active toutes les connexions du fournisseur sur les machines ciblées (modes `auto` / `relay`).
/// - `enable_all = false` : active uniquement les connexions de `target_connection_ids` et désactive les autres du même fournisseur sur chaque machine qui possède la cible (jamais 0 connexion active sur une machine sans cible).
pub(crate) fn switch_fleet_connections_in_registry(
    registry_path: &Path,
    engine: &str,
    machines: &[String],
    target_connection_ids: &[String],
    enable_all: bool,
) -> std::result::Result<Value, String> {
    if !registry_path.is_absolute()
        || registry_path
            .components()
            .any(|p| matches!(p, std::path::Component::ParentDir))
    {
        return Err("account_registry_unsafe".to_string());
    }
    let parent = registry_path
        .parent()
        .ok_or_else(|| "account_registry_unsafe".to_string())?;
    let _lock = acquire_registry_lock(parent)?;
    let original = crate::registry::read_private_registry(registry_path)
        .map_err(|_| "account_registry_unsafe".to_string())?;
    let _ = AgentRegistry::from_json(&original, registry_path)
        .map_err(|_| "account_registry_invalid".to_string())?;
    let mut next: Value =
        serde_json::from_str(&original).map_err(|_| "account_registry_invalid".to_string())?;
    let eng_norm = engine.trim().to_ascii_lowercase();
    let machine_filter: std::collections::BTreeSet<String> = machines
        .iter()
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .collect();
    let target_set: std::collections::BTreeSet<String> = target_connection_ids
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    let rows = next["routing_policy"]["connections"]
        .as_array_mut()
        .ok_or_else(|| "account_routing_unavailable".to_string())?;

    // Recenser par machine quelles connexions de ce moteur sont présentes et si une cible y figure.
    let mut machine_has_target: std::collections::BTreeMap<String, bool> =
        std::collections::BTreeMap::new();
    for row in rows.iter() {
        let r_eng = row
            .get("engine")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        let r_cid = row
            .get("connection_id")
            .and_then(Value::as_str)
            .unwrap_or("");
        let r_agent = row.get("agent_type").and_then(Value::as_str).unwrap_or("");
        let r_mach = row.get("machine_id").and_then(Value::as_str).unwrap_or("");
        if r_eng != eng_norm || (eng_norm == "claude" && is_glm_connection(r_cid, r_agent)) {
            continue;
        }
        if !machine_filter.is_empty() && !machine_filter.contains(r_mach) {
            continue;
        }
        let entry = machine_has_target
            .entry(r_mach.to_string())
            .or_insert(false);
        if target_set.contains(r_cid) {
            *entry = true;
        }
    }

    let mut changed = 0usize;
    let mut enabled_ids = Vec::new();
    let mut disabled_ids = Vec::new();
    let mut skipped_machines = Vec::new();

    for (m, has_t) in &machine_has_target {
        if !enable_all && !has_t {
            skipped_machines.push(m.clone());
        }
    }

    for row in rows.iter_mut() {
        let r_eng = row
            .get("engine")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        let r_cid = row
            .get("connection_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let r_agent = row
            .get("agent_type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let r_mach = row
            .get("machine_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if r_eng != eng_norm || (eng_norm == "claude" && is_glm_connection(&r_cid, &r_agent)) {
            continue;
        }
        if !machine_filter.is_empty() && !machine_filter.contains(&r_mach) {
            continue;
        }
        if !enable_all && !machine_has_target.get(&r_mach).copied().unwrap_or(false) {
            continue;
        }
        let desired = if enable_all {
            true
        } else {
            target_set.contains(&r_cid)
        };
        let was = row.get("enabled").and_then(Value::as_bool).unwrap_or(false);
        if was != desired {
            row["enabled"] = json!(desired);
            changed += 1;
        }
        if desired {
            enabled_ids.push(r_cid);
        } else {
            disabled_ids.push(r_cid);
        }
    }

    if changed > 0 {
        advance(&mut next).map_err(str::to_string)?;
        validate_next(&next, registry_path).map_err(str::to_string)?;
        publish_slot_registry(parent, registry_path, &original, &next)?;
    }

    let reread = crate::registry::read_private_registry(registry_path)
        .map_err(|_| "account_registry_publish_unconfirmed".to_string())?;
    let _ = AgentRegistry::from_json(&reread, registry_path)
        .map_err(|_| "account_registry_publish_unconfirmed".to_string())?;

    Ok(json!({
        "status": "ok",
        "engine": eng_norm,
        "changed": changed,
        "enabled": enabled_ids,
        "disabled": disabled_ids,
        "skipped_machines": skipped_machines,
        "registry_sha256": digest(reread.as_bytes()),
    }))
}

/// Prépare un slot de compte isolé (`account-<slot>`) sur un registre (local ou maître)
/// en clonant `source_connection_id` et en configurant le répertoire isolé de la machine cible.
/// Ajoute aussi le nouvel `agent_type` à `machines.<machine_id>.allowed_agent_types` si présent.
/// Chemin `--registry-file` lu dans une commande ou une définition de service de worker,
/// seulement si elle porte `--machine-id <machine_id>` et un chemin absolu.
fn worker_registry_from_tokens(text: &str, machine_id: &str) -> Option<PathBuf> {
    worker_from_tokens(text)
        .filter(|(machine, _)| machine == machine_id)
        .map(|(_, path)| path)
}

/// Identité et registre portés par une commande ou un service de worker.
fn worker_from_tokens(text: &str) -> Option<(String, PathBuf)> {
    let cleaned = text.replace("<string>", " ").replace("</string>", " ");
    let tokens: Vec<&str> = cleaned.split_whitespace().collect();
    let value_of = |key: &str| {
        tokens
            .iter()
            .position(|t| *t == key)
            .and_then(|i| tokens.get(i + 1).copied())
    };
    let machine = value_of("--machine-id").filter(|_| tokens.contains(&"worker"))?;
    let path = PathBuf::from(value_of("--registry-file")?);
    (path.is_absolute()
        && !path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir)))
    .then(|| (machine.to_string(), path))
}

/// Workers actifs du compte courant sur cet hôte.
fn running_workers() -> Vec<(String, PathBuf)> {
    let uid = bridget_transport::fsutil::effective_uid();
    let Ok(out) = std::process::Command::new("ps")
        .args(["-axww", "-o", "uid=,command="])
        .output()
    else {
        return Vec::new();
    };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| line.trim_start().split_once(char::is_whitespace))
        .filter(|(owner, _)| owner.parse::<u32>().ok() == Some(uid))
        .filter_map(|(_, command)| worker_from_tokens(command))
        .collect()
}

/// Identité Bridget de cet hôte et son registre. Le nom réseau peut différer de
/// l'identité déclarée ; l'unique worker actif fait alors foi.
pub(crate) fn local_worker(host: &str) -> Option<(String, PathBuf)> {
    if let Ok(path) = local_worker_registry_path(host) {
        return Some((host.to_string(), path));
    }
    only_worker(running_workers())
}

fn only_worker(mut workers: Vec<(String, PathBuf)>) -> Option<(String, PathBuf)> {
    workers.sort();
    workers.dedup();
    (workers.len() == 1).then(|| workers.remove(0))
}

/// Registre réellement lu par le worker local de `machine_id` : d'abord la commande du
/// processus worker actif du compte courant, sinon sa définition de service
/// (launchd ou systemd). Aucun chemin deviné : chaque machine peut en avoir un différent.
pub(crate) fn local_worker_registry_path(machine_id: &str) -> std::result::Result<PathBuf, String> {
    if let Some((_, path)) = running_workers()
        .into_iter()
        .find(|(machine, _)| machine == machine_id)
    {
        return Ok(path);
    }
    let home = std::env::var("HOME").unwrap_or_default();
    if home.starts_with('/') {
        for unit in [
            format!("{home}/Library/LaunchAgents/com.bridget.worker.{machine_id}.plist"),
            format!("{home}/.config/systemd/user/bridget-worker-{machine_id}.service"),
        ] {
            if let Ok(text) = fs::read_to_string(&unit)
                && let Some(path) = worker_registry_from_tokens(&text, machine_id)
            {
                return Ok(path);
            }
        }
    }
    Err(format!(
        "worker_registry_not_found : aucun worker Bridget de la machine {machine_id} trouvé sur cet hôte (ni processus actif, ni service launchd ou systemd). Démarrez le worker de {machine_id}, puis relancez la préparation du compte."
    ))
}

pub(crate) fn prepare_fleet_slot_in_registry(
    registry_path: &Path,
    slot_id: &str,
    source_connection_id: &str,
    machine_id: &str,
    profile_dir_override: Option<&Path>,
    create_local_dir: bool,
) -> std::result::Result<Value, String> {
    if !label(slot_id) {
        return Err("account_id_invalid".to_string());
    }
    if !registry_path.is_absolute()
        || registry_path
            .components()
            .any(|p| matches!(p, std::path::Component::ParentDir))
    {
        return Err("account_registry_unsafe".to_string());
    }
    let parent = registry_path
        .parent()
        .ok_or_else(|| "account_registry_unsafe".to_string())?;
    let _lock = acquire_registry_lock(parent)?;
    let original = crate::registry::read_private_registry(registry_path)
        .map_err(|_| "account_registry_unsafe".to_string())?;
    let registry = AgentRegistry::from_json(&original, registry_path)
        .map_err(|_| "account_registry_invalid".to_string())?;
    let policy = registry
        .routing_policy()
        .ok_or_else(|| "account_routing_unavailable".to_string())?;
    let mut next: Value =
        serde_json::from_str(&original).map_err(|_| "account_registry_invalid".to_string())?;

    let connection_id = format!("account-{slot_id}");
    if policy
        .connections
        .iter()
        .any(|c| c.connection_id == connection_id)
    {
        return Ok(json!({
            "status": "already_exists",
            "connection_id": connection_id,
            "machine_id": machine_id,
            "registry": registry_path,
        }));
    }

    let source = policy
        .connections
        .iter()
        .find(|c| c.connection_id == source_connection_id)
        .ok_or_else(|| "account_source_unknown".to_string())?;
    let mut definition = registry
        .get(&source.agent_type)
        .map_err(|_| "account_source_unknown".to_string())?
        .clone();

    let variable = match (source.engine.as_str(), definition.protocol.as_str()) {
        ("codex", "codex_app_server") => "CODEX_HOME",
        ("claude", "claude_stream_json") => "CLAUDE_CONFIG_DIR",
        ("antigravity", "acp") => "GEMINI_DIR",
        _ => return Err("account_adapter_unavailable".to_string()),
    };

    let profile = match profile_dir_override {
        Some(p) => p.to_path_buf(),
        None => parent
            .join("provider-accounts")
            .join(slot_id)
            .join(&source.engine),
    };

    if create_local_dir {
        if let Some(p_parent) = profile.parent() {
            if let Some(gp) = p_parent.parent() {
                private_dir(gp).map_err(str::to_string)?;
            }
            private_dir(p_parent).map_err(str::to_string)?;
        }
        private_dir(&profile).map_err(str::to_string)?;
        if source.engine == "claude" {
            private_dir(&profile.join("anthropic")).map_err(str::to_string)?;
        }
    }

    const AUTH_CLEAR: &[&str] = &[
        "OPENAI_API_KEY",
        "CODEX_API_KEY",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "AGY_ADC_AUTH",
    ];
    definition
        .pass_env
        .retain(|v| v != variable && !AUTH_CLEAR.contains(&v.as_str()));
    definition.capabilities.account_profiles = true;
    match source.engine.as_str() {
        "codex" => definition.codex_home = Some(profile.to_string_lossy().into_owned()),
        "antigravity" => definition.antigravity_home = Some(profile.to_string_lossy().into_owned()),
        _ => definition.claude_config_dir = Some(profile.to_string_lossy().into_owned()),
    }

    let mut connection = source.clone();
    connection.connection_id = connection_id.clone();
    connection.agent_type = connection_id.clone();
    connection.machine_id = machine_id.to_string();
    connection.display_name = Some(slot_id.to_string());
    connection.enabled = true;

    let models = policy
        .model_catalog
        .get(&source.connection_id)
        .cloned()
        .unwrap_or_default();

    next["agents"]
        .as_object_mut()
        .ok_or_else(|| "account_registry_invalid".to_string())?
        .insert(
            connection_id.clone(),
            serde_json::to_value(&definition)
                .map_err(|_| "account_registry_invalid".to_string())?,
        );
    next["routing_policy"]["connections"]
        .as_array_mut()
        .ok_or_else(|| "account_registry_invalid".to_string())?
        .push(
            serde_json::to_value(&connection)
                .map_err(|_| "account_registry_invalid".to_string())?,
        );
    next["routing_policy"]["model_catalog"]
        .as_object_mut()
        .ok_or_else(|| "account_registry_invalid".to_string())?
        .insert(
            connection_id.clone(),
            serde_json::to_value(&models).map_err(|_| "account_registry_invalid".to_string())?,
        );

    // Autoriser le nouvel agent_type sur la machine provisionnée côté maître.
    if let Some(allowed) = next
        .pointer_mut(&format!("/machines/{machine_id}/allowed_agent_types"))
        .and_then(Value::as_array_mut)
        && !allowed.iter().any(|v| v.as_str() == Some(&connection_id))
    {
        allowed.push(json!(connection_id));
    }

    advance(&mut next).map_err(str::to_string)?;
    catalogue_has_room(&next).map_err(str::to_string)?;
    validate_next(&next, registry_path).map_err(str::to_string)?;
    publish_slot_registry(parent, registry_path, &original, &next)?;

    Ok(json!({
        "status": "prepared",
        "connection_id": connection_id,
        "agent_type": connection_id,
        "machine_id": machine_id,
        "engine": source.engine,
        "profile_dir": profile,
        "registry": registry_path,
        "enabled": true,
    }))
}

/// Sauvegarde puis remplace le registre d'un seul geste, sous le verrou de l'appelant.
fn publish_slot_registry(
    parent: &Path,
    registry_path: &Path,
    original: &str,
    next: &Value,
) -> std::result::Result<(), String> {
    let _backup = save_rolling_backup(parent, original)?;
    let bytes =
        serde_json::to_vec_pretty(next).map_err(|_| "account_registry_invalid".to_string())?;
    let temporary = parent.join(format!(".accounts-slot-{}.tmp", uuid::Uuid::new_v4()));
    write_new(&temporary, &bytes).map_err(str::to_string)?;
    // Un écrivain sans verrou garde la priorité : rien n'est effacé en silence.
    if !crate::registry::read_private_registry(registry_path)
        .is_ok_and(|current| current == original)
    {
        let _ = fs::remove_file(&temporary);
        return Err("account_registry_changed".to_string());
    }
    fs::rename(&temporary, registry_path)
        .map_err(|_| "account_registry_publish_failed".to_string())?;
    File::open(parent)
        .and_then(|f| f.sync_all())
        .map_err(|_| "account_registry_publish_unconfirmed".to_string())
}

/// Un profil qui porte une connexion ou des conversations ne se retire jamais
/// ici. Les noms suffisent : aucun contenu n'est lu. Antigravity range tout
/// sous le dossier d'application choisi au lancement, Claude Console sous
/// `anthropic`.
fn profile_in_use(profile: &Path) -> std::result::Result<bool, String> {
    let present = |path: PathBuf| match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err("account_directory_unavailable".to_string()),
    };
    for area in [
        "",
        "anthropic",
        "antigravity-bridget",
        "antigravity-cli",
        ".gemini",
        ".gemini/antigravity-bridget",
        ".gemini/antigravity-cli",
    ] {
        let base = profile.join(area);
        for name in [
            "auth.json",
            ".credentials.json",
            "credentials.json",
            "oauth_creds.json",
            "antigravity-oauth-token",
            "antigravity-oauth-token-unified",
            "jetski_state.pbtxt",
            // Sur macOS le jeton est au trousseau : cette base trahit l'usage.
            "conversation_summaries.db",
            "history.jsonl",
        ] {
            if present(base.join(name))? {
                return Ok(true);
            }
        }
        for name in [
            "sessions",
            "archived_sessions",
            "projects",
            "conversations",
            "credentials",
        ] {
            match fs::read_dir(base.join(name)) {
                Ok(mut entries) => {
                    if entries.next().is_some() {
                        return Ok(true);
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err("account_directory_unavailable".into()),
            }
        }
    }
    Ok(false)
}

fn names_value(value: &Value, name: &str) -> bool {
    match value {
        Value::String(text) => text == name,
        Value::Array(items) => items.iter().any(|item| names_value(item, name)),
        Value::Object(map) => map
            .iter()
            .any(|(key, item)| key == name || names_value(item, name)),
        _ => false,
    }
}

/// Miroir de `prepare_fleet_slot_in_registry`. `check_profile` se demande sur la
/// machine du compte. `expected` porte l'empreinte du profil rendue par l'aperçu :
/// sans elle, rien n'est écrit. Elle couvre la connexion et son lanceur, pas les
/// modèles, que la synchronisation change seule, ni les autres comptes. Le dossier du profil est toujours conservé, et un
/// second appel ne trouve plus rien à retirer.
pub(crate) fn remove_fleet_slot_in_registry(
    registry_path: &Path,
    slot_id: &str,
    machine_id: &str,
    check_profile: bool,
    expected: Option<&str>,
) -> std::result::Result<Value, String> {
    if !label(slot_id) {
        return Err("account_id_invalid".to_string());
    }
    let parent = registry_path
        .parent()
        .filter(|_| registry_path.is_absolute())
        .ok_or_else(|| "account_registry_unsafe".to_string())?;
    let _lock = acquire_registry_lock(parent)?;
    let original = crate::registry::read_private_registry(registry_path)
        .map_err(|_| "account_registry_unsafe".to_string())?;
    let registry = AgentRegistry::from_json(&original, registry_path)
        .map_err(|_| "account_registry_invalid".to_string())?;
    let policy = registry
        .routing_policy()
        .ok_or_else(|| "account_routing_unavailable".to_string())?;
    let connection_id = format!("account-{slot_id}");
    let view = |status: &str, models: usize, sha256: Option<&str>| {
        json!({"status": status, "connection_id": connection_id, "machine_id": machine_id,
            "freed_models": models, "files": "preserved", "registry": registry_path,
            "sha256": sha256})
    };
    let Some(connection) = policy
        .connections
        .iter()
        .find(|c| c.connection_id == connection_id)
    else {
        return Ok(view("absent", 0, None));
    };
    // « local » désigne la machine qui tient ce registre, jamais une autre.
    let own_row = connection.machine_id == "local"
        && (check_profile || machine_id == crate::accounts_connect::local_machine_name());
    if connection.machine_id != machine_id && !own_row {
        return Err("account_machine_mismatch".to_string());
    }
    if connection.agent_type != connection_id {
        return Err("account_not_managed".to_string());
    }
    let profile_of = |agent_type: &str| {
        let definition = registry.get(agent_type).ok()?;
        definition
            .codex_home
            .as_ref()
            .or(definition.claude_config_dir.as_ref())
            .or(definition.antigravity_home.as_ref())
            .cloned()
    };
    let profile = profile_of(&connection_id).ok_or_else(|| "account_not_managed".to_string())?;
    if policy.connections.iter().any(|other| {
        other.connection_id != connection_id
            && other.machine_id == connection.machine_id
            && (other.agent_type == connection_id
                || profile_of(&other.agent_type).as_ref() == Some(&profile))
    }) {
        return Err("account_profile_shared".to_string());
    }
    if check_profile && profile_in_use(Path::new(&profile))? {
        return Err("account_profile_in_use".to_string());
    }
    let models = policy
        .model_catalog
        .get(&connection_id)
        .map_or(0, |models| models.len());
    let mut next: Value =
        serde_json::from_str(&original).map_err(|_| "account_registry_invalid".to_string())?;
    let mut launcher = next["agents"][&connection_id].clone();
    if let Some(capabilities) = launcher
        .get_mut("capabilities")
        .and_then(Value::as_object_mut)
    {
        capabilities.remove("models");
    }
    let mut removed = vec![launcher];
    if let Some(rows) = next["routing_policy"]["connections"].as_array_mut() {
        rows.retain(|row| {
            let keep = row["connection_id"] != connection_id;
            if !keep {
                removed.push(row.clone());
            }
            keep
        });
    }
    let sha256 = digest(Value::Array(removed).to_string().as_bytes());
    for pointer in ["/routing_policy/model_catalog", "/agents"] {
        if let Some(map) = next.pointer_mut(pointer).and_then(Value::as_object_mut) {
            map.remove(&connection_id);
        }
    }
    if let Some(machines) = next.get_mut("machines").and_then(Value::as_object_mut) {
        for machine in machines.values_mut() {
            if let Some(allowed) = machine
                .get_mut("allowed_agent_types")
                .and_then(Value::as_array_mut)
            {
                allowed.retain(|agent| agent != &json!(connection_id));
            }
        }
    }
    // Une règle qui nomme encore ce compte resterait orpheline : la montrer.
    if names_value(&next, &connection_id) {
        return Err("account_still_referenced".to_string());
    }
    advance(&mut next).map_err(str::to_string)?;
    validate_next(&next, registry_path).map_err(str::to_string)?;
    let Some(expected) = expected else {
        return Ok(view("removable", models, Some(&sha256)));
    };
    if expected != sha256 {
        return Err("account_registry_changed".to_string());
    }
    publish_slot_registry(parent, registry_path, &original, &next)?;
    Ok(view("removed", models, Some(&sha256)))
}

fn execute_fleet_subcommand(args: &[String]) -> std::result::Result<Value, String> {
    let sub = args.first().map(String::as_str).unwrap_or("");
    let mut registry_path =
        crate::registry::config_path().map_err(|_| "account_registry_unsafe".to_string())?;
    let mut arb_path: Option<PathBuf> = None;
    let mut engine = String::new();
    let mut machines: Vec<String> = Vec::new();
    let mut targets: Vec<String> = Vec::new();
    let mut enable_all = false;
    let mut slot = String::new();
    let mut from = String::new();
    let mut machine = String::new();
    let mut profile_dir: Option<PathBuf> = None;
    let mut create_dir = false;
    let mut worker_registry = false;
    let mut mode = String::new();
    let mut pinned: Option<String> = None;
    let mut relay: Vec<String> = Vec::new();
    let mut model = String::new();
    let mut tier = String::new();
    let mut account_key = String::new();
    let mut plan_label = String::new();
    let mut monthly_price: Option<u32> = None;
    let mut currency = String::new();
    let mut reset_url = String::new();
    let mut renewal_at: Option<i64> = None;
    let mut cancelled: Option<bool> = None;
    let mut email = String::new();
    let mut force = false;
    let mut check_profile = false;
    let mut expected: Option<String> = None;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => i += 1,
            "--enable-all" => {
                enable_all = true;
                i += 1;
            }
            "--create-dir" => {
                create_dir = true;
                i += 1;
            }
            "--worker-registry" => {
                worker_registry = true;
                i += 1;
            }
            "--force" => {
                force = true;
                i += 1;
            }
            "--check-profile" => {
                check_profile = true;
                i += 1;
            }
            k @ ("--registry" | "--path" | "--engine" | "--machines" | "--targets" | "--slot"
            | "--from" | "--machine" | "--profile-dir" | "--mode" | "--pinned" | "--relay"
            | "--model" | "--tier" | "--account" | "--plan" | "--price" | "--currency"
            | "--reset-url" | "--email" | "--renewal-at" | "--cancelled" | "--expected") => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| format!("argument manquant pour {k}"))?
                    .clone();
                match k {
                    "--registry" => registry_path = PathBuf::from(val),
                    "--path" => arb_path = Some(PathBuf::from(val)),
                    "--engine" => engine = val,
                    "--machines" => {
                        machines = val
                            .split(',')
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                            .collect()
                    }
                    "--targets" => {
                        targets = val
                            .split(',')
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                            .collect()
                    }
                    "--slot" => slot = val,
                    "--from" => from = val,
                    "--machine" => machine = val,
                    "--profile-dir" => profile_dir = Some(PathBuf::from(val)),
                    "--mode" => mode = val,
                    "--pinned" => {
                        pinned = if val.trim().is_empty() {
                            None
                        } else {
                            Some(val)
                        }
                    }
                    "--relay" => {
                        relay = val
                            .split(',')
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                            .collect()
                    }
                    "--model" => model = val,
                    "--tier" => tier = val,
                    "--account" => account_key = val,
                    "--plan" => plan_label = val,
                    "--price" => {
                        monthly_price = val.trim().parse::<u32>().ok().filter(|p| *p > 0);
                    }
                    "--currency" => currency = val,
                    "--reset-url" => reset_url = val,
                    "--renewal-at" => {
                        renewal_at = val.trim().parse::<i64>().ok().filter(|at| *at > 0);
                    }
                    "--cancelled" => {
                        cancelled = match val.trim() {
                            "true" | "yes" | "1" => Some(true),
                            "false" | "no" | "0" => Some(false),
                            other => {
                                return Err(format!(
                                    "--cancelled attend true ou false, reçu {other:?}"
                                ));
                            }
                        };
                    }
                    "--email" => email = val,
                    "--expected" => expected = Some(val),
                    _ => {}
                }
                i += 2;
            }
            other => return Err(format!("option inconnue : {other}")),
        }
    }

    let resolved_arb = arb_path
        .unwrap_or_else(|| crate::account_yield::arbitrage_path_for_registry(&registry_path));

    match sub {
        "switch" => {
            if engine.is_empty() {
                return Err("--engine requis".to_string());
            }
            switch_fleet_connections_in_registry(
                &registry_path,
                &engine,
                &machines,
                &targets,
                enable_all,
            )
        }
        "prepare-slot" => {
            if slot.is_empty() || from.is_empty() || machine.is_empty() {
                return Err("--slot, --from et --machine requis".to_string());
            }
            if worker_registry {
                registry_path = local_worker_registry_path(&machine)?;
            }
            prepare_fleet_slot_in_registry(
                &registry_path,
                &slot,
                &from,
                &machine,
                profile_dir.as_deref(),
                create_dir,
            )
        }
        "remove-slot" => {
            if slot.is_empty() || machine.is_empty() {
                return Err("--slot et --machine requis".to_string());
            }
            if worker_registry {
                registry_path = local_worker_registry_path(&machine)?;
            }
            // Un registre peut ignorer ce profil : le dossier annoncé se contrôle quand même.
            if let Some(profile) = profile_dir.as_deref()
                && profile_in_use(profile)?
            {
                return Err("account_profile_in_use".to_string());
            }
            // Le registre d'une machine connaît le dossier : le vérifier toujours.
            remove_fleet_slot_in_registry(
                &registry_path,
                &slot,
                &machine,
                check_profile || worker_registry,
                expected.as_deref(),
            )
        }
        "arbitrage-get" => {
            let file = crate::account_yield::load_arbitrage_file(&resolved_arb);
            serde_json::to_value(file).map_err(|e| e.to_string())
        }
        "arbitrage-set" => {
            if engine.is_empty() {
                return Err("--engine requis".to_string());
            }
            let parsed_mode = crate::account_yield::ArbitrageMode::parse(&mode)
                .ok_or_else(|| format!("mode invalide : {mode}"))?;
            let mut file = crate::account_yield::load_arbitrage_file(&resolved_arb);
            let key = if machine.is_empty() {
                engine.to_ascii_lowercase()
            } else {
                format!("{}@{}", engine.to_ascii_lowercase(), machine)
            };
            let entry = file.policies.entry(key.clone()).or_default();
            entry.mode = parsed_mode;
            entry.pinned_account = pinned;
            if !relay.is_empty() {
                entry.relay_order = relay;
            }
            file.updated_at = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            crate::account_yield::save_arbitrage_file(&resolved_arb, &file)?;
            Ok(json!({
                "status": "ok",
                "key": key,
                "mode": parsed_mode.as_str(),
                "path": resolved_arb,
            }))
        }
        "tier-set" => {
            if model.is_empty() {
                return Err("--model requis".to_string());
            }
            let parsed_tier = crate::account_yield::ModelTier::parse(&tier)
                .ok_or_else(|| format!("palier invalide : {tier}"))?;
            let mut file = crate::account_yield::load_arbitrage_file(&resolved_arb);
            file.model_tiers.insert(model.clone(), parsed_tier);
            file.updated_at = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            crate::account_yield::save_arbitrage_file(&resolved_arb, &file)?;
            Ok(json!({
                "status": "ok",
                "model": model,
                "tier": parsed_tier.as_u8(),
            }))
        }
        "model-stats" => {
            let file = crate::account_yield::load_arbitrage_file(&resolved_arb);
            let mut declared: Vec<(String, String)> = Vec::new();
            if let Ok(raw) = crate::registry::read_private_registry(&registry_path)
                && let Ok(reg) = AgentRegistry::from_json(&raw, &registry_path)
                && let Some(policy) = reg.routing_policy()
            {
                for conn in &policy.connections {
                    if !conn.enabled {
                        continue;
                    }
                    if let Some(models) = policy.model_catalog.get(&conn.connection_id) {
                        for m in models {
                            let pair = (conn.engine.to_ascii_lowercase(), m.model.clone());
                            if !declared.contains(&pair) {
                                declared.push(pair);
                            }
                        }
                    }
                }
            }
            let db_path = registry_path
                .parent()
                .map(|p| p.join("bridget.db"))
                .or_else(|| crate::accounts_connect::local_core_dir().map(|d| d.join("bridget.db")))
                .unwrap_or_else(|| PathBuf::from("bridget.db"));
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            let stats = crate::account_yield::collect_model_empirical_stats(
                &db_path, &file, &declared, now,
            );
            serde_json::to_value(stats).map_err(|e| e.to_string())
        }
        "profile-set" => {
            if engine.is_empty() || account_key.trim().is_empty() {
                return Err("--engine et --account requis".to_string());
            }
            let key = format!(
                "{}:{}",
                engine.trim().to_ascii_lowercase(),
                account_key.trim().to_ascii_lowercase()
            );
            let mut file = crate::account_yield::load_arbitrage_file(&resolved_arb);
            let meta = crate::account_yield::SubscriptionProfileMeta {
                plan_label: (!plan_label.trim().is_empty()).then(|| plan_label.trim().to_string()),
                monthly_price,
                currency: (!currency.trim().is_empty()).then(|| currency.trim().to_string()),
                reset_url: (!reset_url.trim().is_empty()).then(|| reset_url.trim().to_string()),
                renewal_at,
                cancelled: cancelled.filter(|c| *c),
            };
            file.subscription_profiles.insert(key.clone(), meta.clone());
            file.updated_at = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            crate::account_yield::save_arbitrage_file(&resolved_arb, &file)?;
            Ok(json!({
                "status": "ok",
                "key": key,
                "profile": meta,
            }))
        }
        "vault-list" => crate::macos_agy_vault::vault_list(),
        "vault-save" => {
            let opt = (!email.trim().is_empty()).then_some(email.as_str());
            crate::macos_agy_vault::vault_save(opt)
        }
        "vault-switch" => {
            if email.trim().is_empty() {
                return Err("--email requis".to_string());
            }
            crate::macos_agy_vault::vault_switch(&email, force)
        }
        _ => Err(format!("sous-commande inconnue : {sub}")),
    }
}

#[cfg(test)]
#[path = "provider_accounts_tests.rs"]
mod tests;
