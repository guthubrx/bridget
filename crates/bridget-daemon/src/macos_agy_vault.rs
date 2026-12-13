//! Coffre trousseau macOS pour Antigravity (`bridget-agy-vault`).
//!
//! Sur macOS, `agy` stocke un unique jeton OAuth actif dans `login.keychain-db`
//! sous `service = "gemini"` et `account = "antigravity"`.
//! Ce module permet de sauvegarder chaque compte sous `service = "bridget-agy-vault"`,
//! `account = "<email>"` et de basculer d'un compte a l'autre sans reauthentification
//! navigateur, sans jamais ecrire de secret sur disque ni dans les arguments de processus.

#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

#[cfg(target_os = "macos")]
use std::process::{Command, Stdio};

pub(crate) const AGY_KEYCHAIN_SERVICE: &str = "gemini";
pub(crate) const AGY_KEYCHAIN_ACCOUNT: &str = "antigravity";
pub(crate) const VAULT_KEYCHAIN_SERVICE: &str = "bridget-agy-vault";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct VaultMarker {
    #[serde(default)]
    active_email: Option<String>,
    #[serde(default)]
    switched_at: i64,
    #[serde(default)]
    keychain_sha256: Option<String>,
    /// Empreintes SHA-256 (non secretes) des jetons deja enregistres par email.
    #[serde(default)]
    entries: BTreeMap<String, String>,
}

/// Valide strictement une adresse email avant toute interaction avec `security`.
/// Aucun guillemet, espace, retour ligne ou caractere de controle n'est accepte.
pub(crate) fn validate_email(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.len() < 3 || trimmed.len() > 160 {
        return Err("adresse email invalide (longueur hors bornes)".to_string());
    }
    let mut parts = trimmed.split('@');
    let local = parts.next().unwrap_or("");
    let domain = parts.next().unwrap_or("");
    if parts.next().is_some()
        || local.is_empty()
        || domain.is_empty()
        || !domain.contains('.')
        || domain.starts_with('.')
        || domain.ends_with('.')
    {
        return Err(format!("adresse email invalide : {trimmed}"));
    }
    if !trimmed.bytes().all(|b| {
        b.is_ascii_lowercase()
            || b.is_ascii_digit()
            || matches!(b, b'.' | b'_' | b'+' | b'-' | b'@')
    }) {
        return Err("adresse email invalide (caracteres non autorises)".to_string());
    }
    Ok(trimmed)
}

pub(crate) fn encode_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub(crate) fn decode_hex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    let mut i = 0;
    while i < bytes.len() {
        let hi = hex_nibble(bytes[i])?;
        let lo = hex_nibble(bytes[i + 1])?;
        out.push((hi << 4) | lo);
        i += 2;
    }
    Some(out)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Interprete la sortie de `security find-generic-password -w`.
/// Sur macOS, `security -w` renvoie le texte brut s'il est imprimable sur une ligne,
/// ou une chaine hexadecimale minuscule si la valeur contient des octets non imprimables.
pub(crate) fn decode_security_w_output(raw: &[u8]) -> Vec<u8> {
    let mut end = raw.len();
    while end > 0 && matches!(raw[end - 1], b'\n' | b'\r') {
        end -= 1;
    }
    let trimmed = &raw[..end];
    if !trimmed.is_empty()
        && trimmed.len().is_multiple_of(2)
        && trimmed
            .iter()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
        && let Ok(text) = std::str::from_utf8(trimmed)
        && let Some(decoded) = decode_hex(text)
        && decoded.iter().any(|b| !(0x20..=0x7E).contains(b))
    {
        return decoded;
    }
    trimmed.to_vec()
}

/// Extrait les emails enregistres sous `svce = "bridget-agy-vault"` depuis la sortie
/// metadonnee de `security dump-keychain` (sans option `-d`, donc aucun secret).
pub(crate) fn parse_vault_accounts_from_dump(dump: &str) -> Vec<String> {
    let mut accounts: Vec<String> = Vec::new();
    let mut is_genp = false;
    let mut svce: Option<String> = None;
    let mut acct: Option<String> = None;

    let flush =
        |is_genp: bool, svce: &Option<String>, acct: &Option<String>, out: &mut Vec<String>| {
            if is_genp
                && svce.as_deref() == Some(VAULT_KEYCHAIN_SERVICE)
                && let Some(raw_acct) = acct.as_deref()
                && let Ok(email) = validate_email(raw_acct)
                && !out.contains(&email)
            {
                out.push(email);
            }
        };

    for line in dump.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("keychain:") {
            flush(is_genp, &svce, &acct, &mut accounts);
            is_genp = false;
            svce = None;
            acct = None;
            continue;
        }
        if trimmed == "class: \"genp\"" {
            is_genp = true;
            continue;
        }
        if let Some(val) = extract_keychain_blob_attr(trimmed, "\"svce\"") {
            svce = Some(val);
        } else if let Some(val) = extract_keychain_blob_attr(trimmed, "\"acct\"") {
            acct = Some(val);
        }
    }
    flush(is_genp, &svce, &acct, &mut accounts);
    accounts.sort();
    accounts
}

fn extract_keychain_blob_attr(trimmed_line: &str, attr: &str) -> Option<String> {
    let prefix = format!("{attr}<blob>=\"");
    let rest = trimmed_line.strip_prefix(&prefix)?;
    let end = rest.rfind('"')?;
    Some(rest[..end].to_string())
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    encode_hex(&h.finalize())
}

fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn marker_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    PathBuf::from(home)
        .join(".cache")
        .join("bridget-core")
        .join("macos-agy-vault-active.json")
}

fn load_marker(path: &Path) -> VaultMarker {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<VaultMarker>(&s).ok())
        .unwrap_or_default()
}

fn save_marker(path: &Path, marker: &VaultMarker) {
    let Some(parent) = path.parent() else {
        return;
    };
    let _ = fs::create_dir_all(parent);
    let Ok(bytes) = serde_json::to_vec_pretty(marker) else {
        return;
    };
    let tmp = parent.join(format!(".macos-agy-vault-{}.tmp", uuid::Uuid::new_v4()));
    let write_ok = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .and_then(|mut f| {
            f.write_all(&bytes)?;
            f.sync_all()
        })
        .is_ok();
    if write_ok {
        let _ = fs::rename(&tmp, path);
    } else {
        let _ = fs::remove_file(&tmp);
    }
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn vault_list() -> Result<Value, String> {
    Ok(json!({
        "supported": false,
        "os": std::env::consts::OS,
        "machine_id": crate::accounts_connect::local_machine_name(),
        "accounts": [],
        "active_email": null,
        "busy": false,
        "busy_reason": null,
        "t3_acp_sessions": 0,
    }))
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn vault_save(_email_override: Option<&str>) -> Result<Value, String> {
    Err("coffre trousseau reserve a macOS".to_string())
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn vault_switch(_target_email: &str, _force: bool) -> Result<Value, String> {
    Err("coffre trousseau reserve a macOS".to_string())
}

#[cfg(target_os = "macos")]
fn keychain_read_raw(service: &str, account: &str) -> Result<Vec<u8>, String> {
    let out = Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", service, "-a", account, "-w"])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("echec lancement security : {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "entree trousseau introuvable ou verrouillee ({service}/{account})"
        ));
    }
    let decoded = decode_security_w_output(&out.stdout);
    if decoded.is_empty() {
        return Err(format!("entree trousseau vide ({service}/{account})"));
    }
    Ok(decoded)
}

#[cfg(target_os = "macos")]
fn keychain_write_raw(service: &str, account: &str, bytes: &[u8]) -> Result<(), String> {
    if bytes.is_empty() {
        return Err("jeton trousseau vide".to_string());
    }
    let hex = encode_hex(bytes);
    let mut child = Command::new("/usr/bin/security")
        .arg("-i")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("echec lancement security -i : {e}"))?;
    {
        let Some(mut stdin) = child.stdin.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return Err("entree standard security indisponible".to_string());
        };
        let cmd =
            format!("add-generic-password -U -s \"{service}\" -a \"{account}\" -X \"{hex}\"\n");
        stdin
            .write_all(cmd.as_bytes())
            .map_err(|e| format!("echec ecriture security -i : {e}"))?;
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("echec attente security -i : {e}"))?;
    if !out.status.success() {
        let code = out.status.code().unwrap_or(-1);
        return Err(format!(
            "ecriture trousseau refusee (code {code}, trousseau peut-etre verrouille)"
        ));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn list_vault_accounts_keychain() -> Result<Vec<String>, String> {
    let out = Command::new("/usr/bin/security")
        .arg("dump-keychain")
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("echec lecture metadonnee trousseau : {e}"))?;
    if !out.status.success() {
        return Err("impossible de lister le trousseau macOS".to_string());
    }
    let text = String::from_utf8_lossy(&out.stdout);
    Ok(parse_vault_accounts_from_dump(&text))
}

#[cfg(target_os = "macos")]
fn detect_email_from_cli_log() -> Option<String> {
    let sh = format!(
        "{}; printf '%s' \"$_age\"",
        crate::accounts_connect::antigravity_email_shell("")
    );
    let out = Command::new("/bin/sh")
        .args(["-c", &sh])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    let raw = String::from_utf8_lossy(&out.stdout);
    validate_email(&raw).ok()
}

#[cfg(target_os = "macos")]
fn detect_active_email(current_sha: Option<&str>, marker: &VaultMarker) -> Option<String> {
    if let Some(sha) = current_sha {
        if marker.keychain_sha256.as_deref() == Some(sha)
            && let Some(ref em) = marker.active_email
            && let Ok(valid) = validate_email(em)
        {
            return Some(valid);
        }
        if let Some((email, _)) = marker.entries.iter().find(|(_, v)| v.as_str() == sha)
            && let Ok(valid) = validate_email(email)
        {
            return Some(valid);
        }
    }
    detect_email_from_cli_log()
}

#[cfg(target_os = "macos")]
fn detect_local_agy_activity() -> (bool, Option<String>, usize) {
    let out = Command::new("/bin/ps")
        .args(["-axo", "command="])
        .stdin(Stdio::null())
        .output();
    let Ok(out) = out else {
        return (false, None, 0);
    };
    let text = String::from_utf8_lossy(&out.stdout);
    let mut bridget_busy = false;
    let mut login_busy = false;
    let mut t3_acp_count = 0usize;
    for line in text.lines() {
        let lower = line.to_ascii_lowercase();
        if lower.contains("managed-wrapper") && lower.contains("antigravity") {
            bridget_busy = true;
        }
        if (lower.contains("/agy ") || lower.starts_with("agy "))
            && lower.contains("antigravity-bridget")
        {
            bridget_busy = true;
        }
        if (lower.contains("/agy ") || lower.starts_with("agy ")) && lower.contains("--login") {
            login_busy = true;
        }
        if (lower.contains("/agy ") || lower.starts_with("agy "))
            && lower.contains("antigravity-acp")
        {
            t3_acp_count += 1;
        }
    }
    if bridget_busy {
        (
            true,
            Some("mission Antigravity Bridget active sur ce Mac".to_string()),
            t3_acp_count,
        )
    } else if login_busy {
        (
            true,
            Some("connexion Antigravity interactive en cours sur ce Mac".to_string()),
            t3_acp_count,
        )
    } else {
        (false, None, t3_acp_count)
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn vault_list() -> Result<Value, String> {
    let accounts = list_vault_accounts_keychain()?;
    let mpath = marker_path();
    let marker = load_marker(&mpath);
    let current_sha = keychain_read_raw(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT)
        .ok()
        .map(|b| sha256_hex(&b));
    let active_email = detect_active_email(current_sha.as_deref(), &marker);
    let (busy, busy_reason, t3_acp_sessions) = detect_local_agy_activity();
    Ok(json!({
        "supported": true,
        "os": "macos",
        "machine_id": crate::accounts_connect::local_machine_name(),
        "accounts": accounts,
        "active_email": active_email,
        "has_active_token": current_sha.is_some(),
        "busy": busy,
        "busy_reason": busy_reason,
        "t3_acp_sessions": t3_acp_sessions,
    }))
}

#[cfg(target_os = "macos")]
pub(crate) fn vault_save(email_override: Option<&str>) -> Result<Value, String> {
    let blob = keychain_read_raw(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT)?;
    let sha = sha256_hex(&blob);
    let mpath = marker_path();
    let mut marker = load_marker(&mpath);
    let email = match email_override.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => validate_email(raw)?,
        None => detect_active_email(Some(&sha), &marker).ok_or_else(|| {
            "impossible de determiner l'email actif Antigravity ; preciser --email".to_string()
        })?,
    };
    keychain_write_raw(VAULT_KEYCHAIN_SERVICE, &email, &blob)?;
    marker.active_email = Some(email.clone());
    marker.switched_at = now_unix();
    marker.keychain_sha256 = Some(sha.clone());
    marker.entries.insert(email.clone(), sha);
    save_marker(&mpath, &marker);
    let accounts = list_vault_accounts_keychain().unwrap_or_else(|_| vec![email.clone()]);
    Ok(json!({
        "status": "saved",
        "machine_id": crate::accounts_connect::local_machine_name(),
        "email": email,
        "accounts": accounts,
    }))
}

#[cfg(target_os = "macos")]
pub(crate) fn vault_switch(target_email: &str, force: bool) -> Result<Value, String> {
    let target = validate_email(target_email)?;
    let (busy, busy_reason, t3_acp_sessions) = detect_local_agy_activity();
    if busy && !force {
        let reason = busy_reason.unwrap_or_else(|| "session Antigravity active".to_string());
        return Err(format!("macos_vault_busy: {reason}"));
    }

    let target_blob = keychain_read_raw(VAULT_KEYCHAIN_SERVICE, &target).map_err(|_| {
        format!(
            "compte {target} absent du coffre trousseau macOS : reconnecter une fois ce compte sur ce Mac"
        )
    })?;
    let target_sha = sha256_hex(&target_blob);

    let mpath = marker_path();
    let mut marker = load_marker(&mpath);

    // Sauvegarde automatique du compte actif courant avant bascule si identifie et different.
    let mut previous_saved: Option<String> = None;
    if let Ok(current_blob) = keychain_read_raw(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT) {
        let current_sha = sha256_hex(&current_blob);
        if let Some(current_email) = detect_active_email(Some(&current_sha), &marker)
            && current_email != target
            && current_sha != target_sha
        {
            let _ = keychain_write_raw(VAULT_KEYCHAIN_SERVICE, &current_email, &current_blob);
            marker.entries.insert(current_email.clone(), current_sha);
            previous_saved = Some(current_email);
        }
    }

    keychain_write_raw(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT, &target_blob)?;
    marker.active_email = Some(target.clone());
    marker.switched_at = now_unix();
    marker.keychain_sha256 = Some(target_sha.clone());
    marker.entries.insert(target.clone(), target_sha);
    save_marker(&mpath, &marker);

    let accounts = list_vault_accounts_keychain().unwrap_or_default();
    Ok(json!({
        "status": "switched",
        "machine_id": crate::accounts_connect::local_machine_name(),
        "active_email": target,
        "previous_saved": previous_saved,
        "accounts": accounts,
        "t3_acp_sessions": t3_acp_sessions,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_email_accepts_normal_and_rejects_injection() {
        assert_eq!(
            validate_email("  Marguerite.Vergnais+test@Gmail.com ").unwrap(),
            "marguerite.vergnais+test@gmail.com"
        );
        assert!(validate_email("").is_err());
        assert!(validate_email("no-at-sign.com").is_err());
        assert!(validate_email("a@b").is_err());
        assert!(validate_email("a\"b@example.com").is_err());
        assert!(validate_email("a b@example.com").is_err());
        assert!(validate_email("a@example.com\nrm -rf /").is_err());
    }

    #[test]
    fn decode_security_w_output_handles_ascii_and_hex_binary() {
        let ascii = b"go-keyring-base64:eyJhY2Nlc3NfdG9rZW4iOiJ0ZXN0In0=\n";
        assert_eq!(
            decode_security_w_output(ascii),
            b"go-keyring-base64:eyJhY2Nlc3NfdG9rZW4iOiJ0ZXN0In0="
        );
        let original_bin = b"line1\nline2\x00\xff";
        let hex_line = format!("{}\n", encode_hex(original_bin));
        assert_eq!(decode_security_w_output(hex_line.as_bytes()), original_bin);
    }

    #[test]
    fn parse_vault_accounts_from_dump_extracts_only_bridget_vault_genp() {
        let sample = r#"
keychain: "/Users/moi/Library/Keychains/login.keychain-db"
version: 512
class: "genp"
attributes:
    "acct"<blob>="antigravity"
    "svce"<blob>="gemini"
keychain: "/Users/moi/Library/Keychains/login.keychain-db"
version: 512
class: "genp"
attributes:
    "acct"<blob>="fullflare@gmail.com"
    "svce"<blob>="bridget-agy-vault"
keychain: "/Users/moi/Library/Keychains/login.keychain-db"
version: 512
class: "genp"
attributes:
    "acct"<blob>="marguerite.vergnais@gmail.com"
    "svce"<blob>="bridget-agy-vault"
keychain: "/Users/moi/Library/Keychains/login.keychain-db"
version: 512
class: "inet"
attributes:
    "acct"<blob>="ignored@example.com"
    "svce"<blob>="bridget-agy-vault"
"#;
        assert_eq!(
            parse_vault_accounts_from_dump(sample),
            vec![
                "fullflare@gmail.com".to_string(),
                "marguerite.vergnais@gmail.com".to_string()
            ]
        );
    }
}
