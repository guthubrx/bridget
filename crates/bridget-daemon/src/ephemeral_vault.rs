//! Spec 322 : coffre éphémère hybride pour serveur tiers (skills filtrés en RAM +
//! conversations et profils isolés dans un coffre chiffré sur disque, zéro sudo).
//!
//! Architecture retenue :
//! - Skills & instructions filtrés (~15 à 90 Mio, hors `gstack`/`node_modules`/gros binaires)
//!   -> synchronisés en un flux unique dans `/dev/shm/bridget-<machine>/skills` (`0700` sur Linux)
//!   ou dans le volume chiffré monté (macOS). Surcoût par requête LLM : 0 ms.
//! - Conversations et profils isolés (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `BRIDGET_HOME`)
//!   -> coffre chiffré en espace utilisateur sur disque (`gocryptfs` AES-NI sous Linux,
//!   `hdiutil` APFS chiffré AES-256 `sparsebundle` sous macOS), empreinte RAM fixe ~15 Mio.
//! - La clé de déverrouillage reste exclusivement sur le maître (`vault-keys/<machine>.key`, 0600)
//!   et transite uniquement sur `stdin` SSH au moment du `unlock`.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub(crate) const DEFAULT_MAX_SKILL_FILE_BYTES: u64 = 5 * 1024 * 1024; // 5 Mio
pub(crate) const DEFAULT_EXCLUDED_SKILL_DIRS: &[&str] = &[
    "gstack",
    "node_modules",
    ".git",
    ".venv",
    "venv",
    "target",
    "__pycache__",
    ".cache",
    "dist",
    "build",
];

pub(crate) const THIRD_PARTY_SECURITY_NOTICE: &str = "Protection pragmatique : les conversations restent chiffrées sur disque hors session, les skills ne vivent qu'en RAM (/dev/shm) et les dossiers ~/.claude et ~/.codex du propriétaire du serveur ne sont jamais touchés. Limite connue : pendant une session déverrouillée, les données en cours d'exécution sont en clair en mémoire vive et restent théoriquement observables par un administrateur root actif.";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DeploymentMode {
    Dedicated,
    SharedUser,
    EphemeralThirdParty,
}

impl DeploymentMode {
    pub(crate) fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "dedicated" | "dedie" | "perso" => Ok(Self::Dedicated),
            "shared_user" | "shared" | "partage" => Ok(Self::SharedUser),
            "ephemeral_third_party" | "ephemeral" | "third_party" | "tiers" | "vault" => {
                Ok(Self::EphemeralThirdParty)
            }
            other => Err(format!(
                "deployment_mode_invalid : mode inconnu « {other} » (attendu : dedicated, shared_user ou ephemeral_third_party)."
            )),
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Dedicated => "dedicated",
            Self::SharedUser => "shared_user",
            Self::EphemeralThirdParty => "ephemeral_third_party",
        }
    }

    pub(crate) fn label_fr(self) -> &'static str {
        match self {
            Self::Dedicated => "Machine à soi",
            Self::SharedUser => "Serveur partagé (compte Unix dédié)",
            Self::EphemeralThirdParty => "Serveur tiers chiffré (RAM + coffre disque)",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum VaultOs {
    Linux,
    Macos,
}

impl VaultOs {
    pub(crate) fn parse(raw: &str) -> Self {
        if raw.to_ascii_lowercase().contains("darwin") || raw.to_ascii_lowercase().contains("mac") {
            Self::Macos
        } else {
            Self::Linux
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct VaultRecord {
    pub version: u8,
    pub machine_id: String,
    pub ssh_host: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_hostname: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_port: Option<u16>,
    pub mode: DeploymentMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dedicated_unix_user: Option<String>,
    pub remote_os: VaultOs,
    pub remote_user: String,
    pub remote_home: String,
    pub cipher_path: String,
    pub mount_path: String,
    pub skills_path: String,
    pub claude_config_dir: String,
    pub codex_home: String,
    pub bridget_home: String,
    #[serde(default = "default_excluded_dirs")]
    pub exclude_dirs: Vec<String>,
    #[serde(default = "default_max_skill_bytes")]
    pub max_skill_file_bytes: u64,
    #[serde(default)]
    pub created_at_epoch: u64,
}

fn default_excluded_dirs() -> Vec<String> {
    DEFAULT_EXCLUDED_SKILL_DIRS
        .iter()
        .map(|s| (*s).to_string())
        .collect()
}

fn default_max_skill_bytes() -> u64 {
    DEFAULT_MAX_SKILL_FILE_BYTES
}

impl VaultRecord {
    pub(crate) fn build(
        machine_id: &str,
        ssh_host: &str,
        mode: DeploymentMode,
        remote_os: VaultOs,
        remote_user: &str,
        remote_home: &str,
    ) -> Self {
        let home = remote_home.trim_end_matches('/');
        let base_cache = format!("{home}/.cache");
        let (cipher_path, mount_path, skills_path, claude_dir, codex_dir, bridget_dir) = match mode
        {
            DeploymentMode::EphemeralThirdParty => {
                let cipher = match remote_os {
                    VaultOs::Linux => format!("{base_cache}/bridget-vault-{machine_id}.enc"),
                    VaultOs::Macos => {
                        format!("{base_cache}/bridget-vault-{machine_id}.sparsebundle")
                    }
                };
                let mnt = format!("{base_cache}/bridget-vault-{machine_id}.mnt");
                let skills = match remote_os {
                    VaultOs::Linux => format!("/dev/shm/bridget-{machine_id}/skills"),
                    VaultOs::Macos => format!("{mnt}/skills"),
                };
                (
                    cipher,
                    mnt.clone(),
                    skills,
                    format!("{mnt}/claude"),
                    format!("{mnt}/codex"),
                    format!("{mnt}/bridget-core"),
                )
            }
            DeploymentMode::SharedUser => (
                String::new(),
                String::new(),
                format!("{home}/.agents/skills"),
                format!("{home}/.claude-bridget"),
                format!("{home}/.codex-bridget"),
                format!("{base_cache}/bridget-core"),
            ),
            DeploymentMode::Dedicated => (
                String::new(),
                String::new(),
                format!("{home}/.agents/skills"),
                format!("{home}/.claude"),
                format!("{home}/.codex"),
                format!("{base_cache}/bridget-core"),
            ),
        };
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        Self {
            version: 1,
            machine_id: machine_id.to_owned(),
            ssh_host: ssh_host.to_owned(),
            ssh_hostname: None,
            ssh_port: None,
            mode,
            dedicated_unix_user: None,
            remote_os,
            remote_user: remote_user.to_owned(),
            remote_home: home.to_owned(),
            cipher_path,
            mount_path,
            skills_path,
            claude_config_dir: claude_dir,
            codex_home: codex_dir,
            bridget_home: bridget_dir,
            exclude_dirs: default_excluded_dirs(),
            max_skill_file_bytes: DEFAULT_MAX_SKILL_FILE_BYTES,
            created_at_epoch: now,
        }
    }
}

pub(crate) fn vaults_dir(namespace_root: &Path) -> PathBuf {
    namespace_root.join("vaults")
}

pub(crate) fn vault_keys_dir(namespace_root: &Path) -> PathBuf {
    namespace_root.join("vault-keys")
}

pub(crate) fn vault_record_path(namespace_root: &Path, machine_id: &str) -> PathBuf {
    vaults_dir(namespace_root).join(format!("{machine_id}.json"))
}

pub(crate) fn vault_key_path(namespace_root: &Path, machine_id: &str) -> PathBuf {
    vault_keys_dir(namespace_root).join(format!("{machine_id}.key"))
}

pub(crate) fn worker_credential_path(namespace_root: &Path, machine_id: &str) -> PathBuf {
    vault_keys_dir(namespace_root).join(format!("{machine_id}.worker-cred"))
}

/// Charge ou génère le secret worker (64 hex, 0600) côté maître et retourne
/// `(secret_brut, sha256_fingerprint_64hex, chemin)`.
pub(crate) fn ensure_master_worker_credential(
    namespace_root: &Path,
    machine_id: &str,
) -> Result<(String, String, PathBuf), String> {
    use sha2::{Digest, Sha256};
    if !crate::accounts_connect::valid_machine_id(machine_id) {
        return Err("machine_id_invalid".into());
    }
    let path = worker_credential_path(namespace_root, machine_id);
    let secret = if path.exists() {
        fs::read_to_string(&path)
            .map_err(|e| format!("worker_cred_read_failed ({}) : {e}", path.display()))?
            .trim()
            .to_owned()
    } else {
        let generated = generate_random_passphrase_hex()?;
        write_private_atomic(&path, format!("{generated}\n").as_bytes())?;
        generated
    };
    if secret.len() < 32 {
        return Err("worker_cred_corrupt".into());
    }
    let fp = format!("{:x}", Sha256::digest(secret.as_bytes()));
    Ok((secret, fp, path))
}

fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("chemin parent introuvable pour {}", path.display()))?;
    crate::environment::ensure_private_directory(parent)?;
    let tmp = parent.join(format!(".tmp-{}", uuid::Uuid::new_v4().simple()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| format!("création temporaire impossible ({}) : {e}", tmp.display()))?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("écriture impossible ({}) : {e}", tmp.display())
        })?;
    drop(file);
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!(
            "remplacement atomique impossible ({}) : {e}",
            path.display()
        )
    })
}

/// Génère 32 octets aléatoires cryptographiques (encodés en 64 caractères hex) depuis `/dev/urandom`.
fn generate_random_passphrase_hex() -> Result<String, String> {
    let mut buf = [0u8; 32];
    let mut urandom = fs::File::open("/dev/urandom")
        .map_err(|e| format!("urandom_unavailable : impossible de lire /dev/urandom : {e}"))?;
    urandom
        .read_exact(&mut buf)
        .map_err(|e| format!("urandom_read_failed : {e}"))?;
    let mut hex = String::with_capacity(64);
    for b in buf {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

/// Charge la clé privée du coffre stockée uniquement sur le maître, ou la crée en mode 0600.
pub(crate) fn ensure_master_vault_key(
    namespace_root: &Path,
    machine_id: &str,
) -> Result<(String, PathBuf, bool), String> {
    if !crate::accounts_connect::valid_machine_id(machine_id) {
        return Err("machine_id_invalid".into());
    }
    let path = vault_key_path(namespace_root, machine_id);
    if path.exists() {
        let raw = fs::read_to_string(&path)
            .map_err(|e| format!("vault_key_read_failed ({}) : {e}", path.display()))?;
        let trimmed = raw.trim().to_owned();
        if trimmed.len() < 32 {
            return Err(format!(
                "vault_key_corrupt : clé trop courte dans {}",
                path.display()
            ));
        }
        return Ok((trimmed, path, false));
    }
    let key = generate_random_passphrase_hex()?;
    write_private_atomic(&path, format!("{key}\n").as_bytes())?;
    Ok((key, path, true))
}

pub(crate) fn save_vault_record(
    namespace_root: &Path,
    record: &VaultRecord,
) -> Result<PathBuf, String> {
    if !crate::accounts_connect::valid_machine_id(&record.machine_id) {
        return Err("machine_id_invalid".into());
    }
    let path = vault_record_path(namespace_root, &record.machine_id);
    let body = serde_json::to_string_pretty(record).map_err(|e| e.to_string())?;
    write_private_atomic(&path, body.as_bytes())?;
    Ok(path)
}

pub(crate) fn load_vault_record(
    namespace_root: &Path,
    machine_id: &str,
) -> Result<Option<VaultRecord>, String> {
    if !crate::accounts_connect::valid_machine_id(machine_id) {
        return Err("machine_id_invalid".into());
    }
    let path = vault_record_path(namespace_root, machine_id);
    if !path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("vault_record_read_failed ({}) : {e}", path.display()))?;
    let parsed: VaultRecord = serde_json::from_str(&raw)
        .map_err(|e| format!("vault_record_invalid ({}) : {e}", path.display()))?;
    Ok(Some(parsed))
}

pub(crate) fn list_vault_records(namespace_root: &Path) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let dir = vaults_dir(namespace_root);
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) == Some("json")
                && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
            {
                out.insert(stem.to_owned());
            }
        }
    }
    out
}

pub(crate) fn load_all_vault_records(
    namespace_root: &Path,
) -> std::collections::BTreeMap<String, VaultRecord> {
    let mut out = std::collections::BTreeMap::new();
    for id in list_vault_records(namespace_root) {
        if let Ok(Some(rec)) = load_vault_record(namespace_root, &id) {
            out.insert(id, rec);
        }
    }
    out
}

fn sh_q(value: &str) -> String {
    crate::accounts_connect::sh_quote(value)
}

/// Construit le script POSIX distant pour déverrouiller le coffre en lisant la clé sur `stdin`.
pub(crate) fn build_unlock_script(record: &VaultRecord) -> Result<String, String> {
    if record.mode != DeploymentMode::EphemeralThirdParty {
        return Err(format!(
            "vault_not_ephemeral : la machine « {} » est en mode {} et n'utilise pas de coffre éphémère.",
            record.machine_id,
            record.mode.as_str()
        ));
    }
    let cipher = sh_q(&record.cipher_path);
    let mnt = sh_q(&record.mount_path);
    let skills = sh_q(&record.skills_path);
    let claude = sh_q(&record.claude_config_dir);
    let codex = sh_q(&record.codex_home);
    let bridget = sh_q(&record.bridget_home);

    let script = match record.remote_os {
        VaultOs::Linux => format!(
            r#"set -eu
export PATH="$HOME/.local/bin:$PATH"
umask 077
IFS= read -r VAULT_PASS
[ -n "$VAULT_PASS" ] || {{ echo "vault_passphrase_empty" >&2; exit 21; }}
if ! command -v gocryptfs >/dev/null 2>&1; then
  echo "gocryptfs_missing : installez gocryptfs en espace utilisateur (sans sudo : binaire statique dans ~/.local/bin/gocryptfs ou paquet système gocryptfs)." >&2
  exit 22
fi
CIPHER={cipher}
MNT={mnt}
SKILLS={skills}
mkdir -p -m 0700 "$CIPHER" "$MNT"
if [ ! -f "$CIPHER/gocryptfs.conf" ]; then
  printf '%s\n' "$VAULT_PASS" | gocryptfs -init -q "$CIPHER" >/dev/null
  INITIALIZED=1
else
  INITIALIZED=0
fi
if mountpoint -q "$MNT" 2>/dev/null || grep -qs " $MNT " /proc/mounts 2>/dev/null; then
  MOUNTED_NOW=0
else
  printf '%s\n' "$VAULT_PASS" | gocryptfs -q "$CIPHER" "$MNT"
  MOUNTED_NOW=1
fi
unset VAULT_PASS
mkdir -p -m 0700 {claude} {codex} {bridget} "$(dirname "$SKILLS")" "$SKILLS"
printf '{{"unlocked":true,"backend":"gocryptfs","initialized":%s,"mounted_now":%s,"mount_path":%s,"skills_path":%s}}\n' \
  "$INITIALIZED" "$MOUNTED_NOW" '"{}"' '"{}"'
"#,
            record.mount_path.replace('"', "\\\""),
            record.skills_path.replace('"', "\\\""),
        ),
        VaultOs::Macos => {
            let volname = format!("bridget-vault-{}", record.machine_id);
            let volname_q = sh_q(&volname);
            format!(
                r#"set -eu
export PATH="$HOME/.local/bin:$PATH"
umask 077
IFS= read -r VAULT_PASS
[ -n "$VAULT_PASS" ] || {{ echo "vault_passphrase_empty" >&2; exit 21; }}
CIPHER={cipher}
MNT={mnt}
SKILLS={skills}
mkdir -p -m 0700 "$(dirname "$CIPHER")" "$MNT"
if [ ! -d "$CIPHER" ]; then
  printf '%s\0' "$VAULT_PASS" | hdiutil create -size 100g -type SPARSEBUNDLE -fs APFS -encryption AES-256 -stdinpass -volname {volname_q} "$CIPHER" >/dev/null
  INITIALIZED=1
else
  INITIALIZED=0
fi
if mount | grep -Fq " on $MNT "; then
  MOUNTED_NOW=0
else
  printf '%s\0' "$VAULT_PASS" | hdiutil attach -stdinpass -nobrowse -mountpoint "$MNT" "$CIPHER" >/dev/null
  MOUNTED_NOW=1
fi
unset VAULT_PASS
mkdir -p -m 0700 {claude} {codex} {bridget} "$SKILLS"
printf '{{"unlocked":true,"backend":"hdiutil_apfs","initialized":%s,"mounted_now":%s,"mount_path":%s,"skills_path":%s}}\n' \
  "$INITIALIZED" "$MOUNTED_NOW" '"{}"' '"{}"'
"#,
                record.mount_path.replace('"', "\\\""),
                record.skills_path.replace('"', "\\\""),
            )
        }
    };
    Ok(script)
}

/// Construit le script POSIX distant pour verrouiller le coffre et purger les skills en RAM.
pub(crate) fn build_lock_script(record: &VaultRecord) -> Result<String, String> {
    if record.mode != DeploymentMode::EphemeralThirdParty {
        return Err(format!(
            "vault_not_ephemeral : la machine « {} » est en mode {} et n'utilise pas de coffre éphémère.",
            record.machine_id,
            record.mode.as_str()
        ));
    }
    let mnt = sh_q(&record.mount_path);
    let skills_root = match record.remote_os {
        VaultOs::Linux => sh_q(&format!("/dev/shm/bridget-{}", record.machine_id)),
        VaultOs::Macos => sh_q(&record.skills_path),
    };
    let script = match record.remote_os {
        VaultOs::Linux => format!(
            r#"set -eu
export PATH="$HOME/.local/bin:$PATH"
MNT={mnt}
SKILLS_ROOT={skills_root}
UNMOUNTED=0
if mountpoint -q "$MNT" 2>/dev/null || grep -qs " $MNT " /proc/mounts 2>/dev/null; then
  if command -v fusermount3 >/dev/null 2>&1; then
    fusermount3 -u "$MNT"
  elif command -v fusermount >/dev/null 2>&1; then
    fusermount -u "$MNT"
  else
    umount "$MNT"
  fi
  UNMOUNTED=1
fi
WIPED_RAM=0
if [ -d "$SKILLS_ROOT" ]; then
  rm -rf "$SKILLS_ROOT"
  WIPED_RAM=1
fi
printf '{{"locked":true,"backend":"gocryptfs","unmounted":%s,"ram_skills_wiped":%s}}\n' "$UNMOUNTED" "$WIPED_RAM"
"#
        ),
        VaultOs::Macos => format!(
            r#"set -eu
export PATH="$HOME/.local/bin:$PATH"
MNT={mnt}
UNMOUNTED=0
if mount | grep -Fq " on $MNT "; then
  hdiutil detach "$MNT" >/dev/null
  UNMOUNTED=1
fi
printf '{{"locked":true,"backend":"hdiutil_apfs","unmounted":%s,"ram_skills_wiped":%s}}\n' "$UNMOUNTED" "$UNMOUNTED"
"#
        ),
    };
    Ok(script)
}

/// Construit le script POSIX distant de lecture d'état du coffre (sans déverrouiller ni modifier).
pub(crate) fn build_status_script(record: &VaultRecord) -> String {
    let cipher = sh_q(&record.cipher_path);
    let mnt = sh_q(&record.mount_path);
    let skills = sh_q(&record.skills_path);
    match record.remote_os {
        VaultOs::Linux => format!(
            r#"set -u
export PATH="$HOME/.local/bin:$PATH"
CIPHER={cipher}
MNT={mnt}
SKILLS={skills}
MOUNTED=0
if mountpoint -q "$MNT" 2>/dev/null || grep -qs " $MNT " /proc/mounts 2>/dev/null; then MOUNTED=1; fi
CIPHER_EXISTS=0
CIPHER_KB=0
if [ -d "$CIPHER" ]; then CIPHER_EXISTS=1; CIPHER_KB=$(du -sk "$CIPHER" 2>/dev/null | awk '{{print $1}}'); fi
SKILLS_COUNT=0
SKILLS_KB=0
if [ -d "$SKILLS" ]; then
  SKILLS_COUNT=$(find "$SKILLS" -maxdepth 2 -name SKILL.md 2>/dev/null | wc -l | tr -d ' ')
  SKILLS_KB=$(du -sk "$SKILLS" 2>/dev/null | awk '{{print $1}}')
fi
SHM_FREE_MB=$(df -Pm /dev/shm 2>/dev/null | awk 'NR==2{{print $4}}')
GOCRYPT=$(command -v gocryptfs >/dev/null 2>&1 && echo 1 || echo 0)
printf '{{"mounted":%s,"cipher_exists":%s,"cipher_kb":%s,"skills_count":%s,"skills_kb":%s,"shm_free_mb":%s,"tool_available":%s,"backend":"gocryptfs"}}\n' \
  "$MOUNTED" "$CIPHER_EXISTS" "${{CIPHER_KB:-0}}" "${{SKILLS_COUNT:-0}}" "${{SKILLS_KB:-0}}" "${{SHM_FREE_MB:-0}}" "$GOCRYPT"
"#
        ),
        VaultOs::Macos => format!(
            r#"set -u
export PATH="$HOME/.local/bin:$PATH"
CIPHER={cipher}
MNT={mnt}
SKILLS={skills}
MOUNTED=0
if mount | grep -Fq " on $MNT "; then MOUNTED=1; fi
CIPHER_EXISTS=0
CIPHER_KB=0
if [ -d "$CIPHER" ]; then CIPHER_EXISTS=1; CIPHER_KB=$(du -sk "$CIPHER" 2>/dev/null | awk '{{print $1}}'); fi
SKILLS_COUNT=0
SKILLS_KB=0
if [ "$MOUNTED" = "1" ] && [ -d "$SKILLS" ]; then
  SKILLS_COUNT=$(find "$SKILLS" -maxdepth 2 -name SKILL.md 2>/dev/null | wc -l | tr -d ' ')
  SKILLS_KB=$(du -sk "$SKILLS" 2>/dev/null | awk '{{print $1}}')
fi
HDIUTIL=$(command -v hdiutil >/dev/null 2>&1 && echo 1 || echo 0)
printf '{{"mounted":%s,"cipher_exists":%s,"cipher_kb":%s,"skills_count":%s,"skills_kb":%s,"shm_free_mb":0,"tool_available":%s,"backend":"hdiutil_apfs"}}\n' \
  "$MOUNTED" "$CIPHER_EXISTS" "${{CIPHER_KB:-0}}" "${{SKILLS_COUNT:-0}}" "${{SKILLS_KB:-0}}" "$HDIUTIL"
"#
        ),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FilteredSkillsPlan {
    pub relative_files: Vec<PathBuf>,
    pub total_bytes: u64,
    pub skipped_dirs: Vec<String>,
    pub skipped_large_files: usize,
}

/// Sélectionne les fichiers de skills légers à synchroniser en RAM (exclut `gstack`,
/// `node_modules`, `.git`, gros binaires > `max_file_bytes` et liens symboliques).
pub(crate) fn collect_filtered_skills_files(
    source_root: &Path,
    exclude_dirs: &[String],
    max_file_bytes: u64,
) -> Result<FilteredSkillsPlan, String> {
    if !source_root.is_dir() {
        return Err(format!(
            "skills_source_missing : dossier introuvable ({})",
            source_root.display()
        ));
    }
    let excluded: BTreeSet<&str> = exclude_dirs.iter().map(String::as_str).collect();
    let mut files = Vec::new();
    let mut skipped_dirs_set = BTreeSet::new();
    let mut skipped_large_files = 0usize;
    let mut total_bytes = 0u64;

    fn walk(
        root: &Path,
        current: &Path,
        excluded: &BTreeSet<&str>,
        max_file_bytes: u64,
        files: &mut Vec<PathBuf>,
        skipped_dirs: &mut BTreeSet<String>,
        skipped_large_files: &mut usize,
        total_bytes: &mut u64,
    ) -> Result<(), String> {
        let entries = fs::read_dir(current)
            .map_err(|e| format!("lecture dossier impossible ({}) : {e}", current.display()))?;
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                if excluded.contains(name_str.as_ref()) {
                    skipped_dirs.insert(name_str.into_owned());
                    continue;
                }
                walk(
                    root,
                    &path,
                    excluded,
                    max_file_bytes,
                    files,
                    skipped_dirs,
                    skipped_large_files,
                    total_bytes,
                )?;
            } else if meta.is_file() {
                let len = meta.len();
                if len > max_file_bytes {
                    *skipped_large_files += 1;
                    continue;
                }
                if let Ok(rel) = path.strip_prefix(root) {
                    files.push(rel.to_path_buf());
                    *total_bytes = total_bytes.saturating_add(len);
                }
            }
        }
        Ok(())
    }

    walk(
        source_root,
        source_root,
        &excluded,
        max_file_bytes,
        &mut files,
        &mut skipped_dirs_set,
        &mut skipped_large_files,
        &mut total_bytes,
    )?;
    files.sort();
    Ok(FilteredSkillsPlan {
        relative_files: files,
        total_bytes,
        skipped_dirs: skipped_dirs_set.into_iter().collect(),
        skipped_large_files,
    })
}

fn run_ssh_script(
    ssh_host: &str,
    script: &str,
    stdin_payload: Option<&str>,
) -> Result<String, String> {
    let mut cmd = Command::new("ssh");
    cmd.args([
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=8",
        ssh_host,
        "sh",
        "-s",
    ])
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    // Note : quand stdin transporte la clé, on passe le script via `sh -c <script>`
    // afin que `stdin` reste 100 % réservé à la passphrase (jamais dans argv ni `ps`).
    let mut child = if stdin_payload.is_some() {
        let mut c = Command::new("ssh");
        c.args([
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=8",
            ssh_host,
            // SSH concatène ses arguments en une seule ligne que le shell distant
            // re-découpe : sans guillemets, `sh -c set -eu ...` exécutait `set` seul
            // (variables affichées) et le reste du script hors de `set -eu`.
            &format!("sh -c {}", sh_q(script)),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("ssh_spawn_failed : {e}"))?
    } else {
        cmd.spawn().map_err(|e| format!("ssh_spawn_failed : {e}"))?
    };

    if let Some(mut stdin) = child.stdin.take() {
        let data = stdin_payload.unwrap_or(script);
        let _ = stdin.write_all(data.as_bytes());
        if !data.ends_with('\n') {
            let _ = stdin.write_all(b"\n");
        }
    }

    let out = child
        .wait_with_output()
        .map_err(|e| format!("ssh_wait_failed : {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
    if !out.status.success() {
        let msg = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("code retour {}", out.status)
        };
        return Err(msg);
    }
    Ok(stdout)
}

pub(crate) fn vault_status(namespace_root: &Path, machine_id: &str) -> Result<Value, String> {
    let record = load_vault_record(namespace_root, machine_id)?.ok_or_else(|| {
        format!("vault_not_configured : aucun profil de coffre trouvé pour « {machine_id} ».")
    })?;
    if record.mode != DeploymentMode::EphemeralThirdParty {
        return Ok(json!({
            "machine_id": record.machine_id,
            "mode": record.mode.as_str(),
            "mode_label": record.mode.label_fr(),
            "ephemeral": false,
            "record": record,
        }));
    }
    let script = build_status_script(&record);
    let raw = run_ssh_script(&record.ssh_host, &script, None)?;
    let remote: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({ "raw": raw }));
    let key_exists = vault_key_path(namespace_root, machine_id).exists();
    Ok(json!({
        "machine_id": record.machine_id,
        "ssh_host": record.ssh_host,
        "mode": record.mode.as_str(),
        "mode_label": record.mode.label_fr(),
        "ephemeral": true,
        "master_key_present": key_exists,
        "mounted": remote["mounted"].as_u64() == Some(1),
        "cipher_exists": remote["cipher_exists"].as_u64() == Some(1),
        "cipher_kb": remote["cipher_kb"].as_u64().unwrap_or(0),
        "skills_count": remote["skills_count"].as_u64().unwrap_or(0),
        "skills_kb": remote["skills_kb"].as_u64().unwrap_or(0),
        "shm_free_mb": remote["shm_free_mb"].as_u64().unwrap_or(0),
        "tool_available": remote["tool_available"].as_u64() == Some(1),
        "backend": remote["backend"].as_str().unwrap_or("unknown"),
        "paths": {
            "cipher": record.cipher_path,
            "mount": record.mount_path,
            "skills": record.skills_path,
            "claude_config_dir": record.claude_config_dir,
            "codex_home": record.codex_home,
        },
        "security_notice": THIRD_PARTY_SECURITY_NOTICE,
    }))
}

pub(crate) fn vault_unlock(namespace_root: &Path, machine_id: &str) -> Result<Value, String> {
    let record = load_vault_record(namespace_root, machine_id)?.ok_or_else(|| {
        format!("vault_not_configured : aucun profil de coffre trouvé pour « {machine_id} ».")
    })?;
    let (key, key_path, key_created) = ensure_master_vault_key(namespace_root, machine_id)?;
    let script = build_unlock_script(&record)?;
    let raw = run_ssh_script(&record.ssh_host, &script, Some(&key))?;
    let remote: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({ "raw": raw }));
    Ok(json!({
        "status": "ok",
        "action": "unlock",
        "machine_id": record.machine_id,
        "ssh_host": record.ssh_host,
        "master_key_path": key_path.display().to_string(),
        "master_key_created": key_created,
        "remote": remote,
        "security_notice": THIRD_PARTY_SECURITY_NOTICE,
    }))
}

pub(crate) fn vault_lock(namespace_root: &Path, machine_id: &str) -> Result<Value, String> {
    let record = load_vault_record(namespace_root, machine_id)?.ok_or_else(|| {
        format!("vault_not_configured : aucun profil de coffre trouvé pour « {machine_id} ».")
    })?;
    let script = build_lock_script(&record)?;
    let raw = run_ssh_script(&record.ssh_host, &script, None)?;
    let remote: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({ "raw": raw }));
    Ok(json!({
        "status": "ok",
        "action": "lock",
        "machine_id": record.machine_id,
        "ssh_host": record.ssh_host,
        "remote": remote,
    }))
}

pub(crate) fn default_local_skills_dir() -> Result<PathBuf, String> {
    let home = std::env::var("HOME").map_err(|_| "variable HOME absente".to_string())?;
    Ok(PathBuf::from(home).join(".agents/skills"))
}

pub(crate) fn vault_sync_skills(
    namespace_root: &Path,
    machine_id: &str,
    skills_source_override: Option<&Path>,
) -> Result<Value, String> {
    let record = load_vault_record(namespace_root, machine_id)?.ok_or_else(|| {
        format!("vault_not_configured : aucun profil de coffre trouvé pour « {machine_id} ».")
    })?;
    let source = match skills_source_override {
        Some(p) => p.to_path_buf(),
        None => default_local_skills_dir()?,
    };
    let plan =
        collect_filtered_skills_files(&source, &record.exclude_dirs, record.max_skill_file_bytes)?;
    if plan.relative_files.is_empty() {
        return Err(format!(
            "skills_empty : aucun fichier de skill retenu dans {}",
            source.display()
        ));
    }

    // Crée une liste temporaire de chemins pour `tar -T` (évite toute limite ARG_MAX)
    // et streame directement vers `ssh ... tar -xf -` dans le dossier RAM 0700.
    let list_path = std::env::temp_dir().join(format!(
        "bridget-skills-{}.list",
        uuid::Uuid::new_v4().simple()
    ));
    let mut list_body = String::new();
    for rel in &plan.relative_files {
        list_body.push_str(&rel.to_string_lossy());
        list_body.push('\n');
    }
    write_private_atomic(&list_path, list_body.as_bytes())?;

    let tar_out = Command::new("tar")
        .arg("-C")
        .arg(&source)
        .arg("-cf")
        .arg("-")
        .arg("-T")
        .arg(&list_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output();
    let _ = fs::remove_file(&list_path);
    let tar_out = tar_out.map_err(|e| format!("tar_failed : {e}"))?;
    if !tar_out.status.success() {
        return Err(format!(
            "tar_pack_failed : {}",
            String::from_utf8_lossy(&tar_out.stderr).trim()
        ));
    }

    let remote_skills = sh_q(&record.skills_path);
    let remote_cmd = format!(
        "set -eu; umask 077; rm -rf {remote_skills}; mkdir -p -m 0700 \"$(dirname {remote_skills})\" {remote_skills}; tar -xf - -C {remote_skills}"
    );
    let mut ssh = Command::new("ssh")
        .args([
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            &record.ssh_host,
            "sh",
            "-c",
            &remote_cmd,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("ssh_sync_spawn_failed : {e}"))?;
    if let Some(mut stdin) = ssh.stdin.take() {
        stdin
            .write_all(&tar_out.stdout)
            .map_err(|e| format!("ssh_sync_write_failed : {e}"))?;
    }
    let ssh_out = ssh
        .wait_with_output()
        .map_err(|e| format!("ssh_sync_wait_failed : {e}"))?;
    if !ssh_out.status.success() {
        return Err(format!(
            "skills_sync_failed : {}",
            String::from_utf8_lossy(&ssh_out.stderr).trim()
        ));
    }
    Ok(json!({
        "status": "ok",
        "action": "sync_skills",
        "machine_id": record.machine_id,
        "ssh_host": record.ssh_host,
        "target_path": record.skills_path,
        "files_synced": plan.relative_files.len(),
        "total_bytes": plan.total_bytes,
        "total_mib": (plan.total_bytes as f64 / (1024.0 * 1024.0) * 100.0).round() / 100.0,
        "skipped_dirs": plan.skipped_dirs,
        "skipped_large_files": plan.skipped_large_files,
    }))
}

/// CLI : `bridget vault <status|unlock|lock|sync-skills> --machine <id> [--skills-dir <dir>] [--json]`
pub(crate) fn run_cli(args: &[String]) -> Result<Value, String> {
    let action = args.first().map(String::as_str).ok_or(
        "usage : bridget vault <status|unlock|lock|sync-skills> --machine <id> [--skills-dir <dir>] [--json]",
    )?;
    let mut machine: Option<String> = None;
    let mut skills_dir: Option<PathBuf> = None;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--machine" if i + 1 < args.len() => {
                machine = Some(args[i + 1].clone());
                i += 1;
            }
            "--skills-dir" if i + 1 < args.len() => {
                skills_dir = Some(PathBuf::from(&args[i + 1]));
                i += 1;
            }
            "--json" => {}
            other if !other.starts_with('-') && machine.is_none() => {
                machine = Some(other.to_owned());
            }
            other => return Err(format!("argument inconnu : {other}")),
        }
        i += 1;
    }
    let machine = machine.ok_or("usage : --machine <id> est requis")?;
    let config = crate::daemon::DaemonConfig::default();
    let namespace_root = config
        .db_path
        .parent()
        .ok_or("namespace_root_unavailable")?
        .to_path_buf();
    match action {
        "status" => vault_status(&namespace_root, &machine),
        "unlock" => vault_unlock(&namespace_root, &machine),
        "lock" => vault_lock(&namespace_root, &machine),
        "sync-skills" => vault_sync_skills(&namespace_root, &machine, skills_dir.as_deref()),
        other => Err(format!(
            "action vault inconnue : « {other} » (attendu : status, unlock, lock ou sync-skills)"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn spec322_ephemeral_vault_key_and_record_roundtrip() {
        let dir = std::env::temp_dir().join(format!("bridget-v322-{}", uuid::Uuid::new_v4()));
        crate::environment::ensure_private_directory(&dir).unwrap();
        let (k1, p1, created1) = ensure_master_vault_key(&dir, "vps-tiers").unwrap();
        assert!(created1);
        assert_eq!(k1.len(), 64);
        let mode = fs::metadata(&p1).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "la clé maître doit être strictement en 0600");

        let (k2, p2, created2) = ensure_master_vault_key(&dir, "vps-tiers").unwrap();
        assert!(!created2);
        assert_eq!(k1, k2);
        assert_eq!(p1, p2);

        let rec = VaultRecord::build(
            "vps-tiers",
            "vps-tiers",
            DeploymentMode::EphemeralThirdParty,
            VaultOs::Linux,
            "francois",
            "/home/francois",
        );
        assert_eq!(rec.skills_path, "/dev/shm/bridget-vps-tiers/skills");
        assert_eq!(
            rec.cipher_path,
            "/home/francois/.cache/bridget-vault-vps-tiers.enc"
        );
        assert_eq!(
            rec.claude_config_dir,
            "/home/francois/.cache/bridget-vault-vps-tiers.mnt/claude"
        );
        save_vault_record(&dir, &rec).unwrap();
        let loaded = load_vault_record(&dir, "vps-tiers").unwrap().unwrap();
        assert_eq!(loaded, rec);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn spec322_ephemeral_vault_scripts_linux_and_macos() {
        let linux = VaultRecord::build(
            "client-srv",
            "client-srv",
            DeploymentMode::EphemeralThirdParty,
            VaultOs::Linux,
            "moi",
            "/home/moi",
        );
        let u_lin = build_unlock_script(&linux).unwrap();
        assert!(u_lin.contains("gocryptfs -init"));
        assert!(u_lin.contains("IFS= read -r VAULT_PASS"));
        assert!(u_lin.contains("/dev/shm/bridget-client-srv/skills"));
        let l_lin = build_lock_script(&linux).unwrap();
        assert!(l_lin.contains("fusermount"));
        assert!(l_lin.contains("rm -rf"));

        let mac = VaultRecord::build(
            "mac-tiers",
            "mac-tiers",
            DeploymentMode::EphemeralThirdParty,
            VaultOs::Macos,
            "moi",
            "/Users/moi",
        );
        let u_mac = build_unlock_script(&mac).unwrap();
        assert!(u_mac.contains("hdiutil create"));
        assert!(u_mac.contains("AES-256"));
        assert!(u_mac.contains("-stdinpass"));
        let l_mac = build_lock_script(&mac).unwrap();
        assert!(l_mac.contains("hdiutil detach"));
    }

    #[test]
    fn spec322_ephemeral_vault_filters_heavy_skills_and_large_files() {
        let dir = std::env::temp_dir().join(format!("bridget-sk322-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("bridget")).unwrap();
        fs::create_dir_all(dir.join("gstack/bin")).unwrap();
        fs::create_dir_all(dir.join("my-skill/node_modules/pkg")).unwrap();
        fs::write(dir.join("bridget/SKILL.md"), "# bridget\n").unwrap();
        fs::write(dir.join("gstack/bin/heavy"), vec![1u8; 64]).unwrap();
        fs::write(dir.join("my-skill/SKILL.md"), "# ok\n").unwrap();
        fs::write(dir.join("my-skill/node_modules/pkg/a.js"), "x").unwrap();
        fs::write(dir.join("my-skill/huge.bin"), vec![0u8; 2048]).unwrap();

        let plan = collect_filtered_skills_files(
            &dir,
            &default_excluded_dirs(),
            1024, // max 1 Kio pour le test
        )
        .unwrap();
        assert_eq!(
            plan.relative_files,
            vec![
                PathBuf::from("bridget/SKILL.md"),
                PathBuf::from("my-skill/SKILL.md")
            ]
        );
        assert_eq!(plan.skipped_large_files, 1);
        assert!(plan.skipped_dirs.contains(&"gstack".to_string()));
        assert!(plan.skipped_dirs.contains(&"node_modules".to_string()));
        let _ = fs::remove_dir_all(&dir);
    }
}
