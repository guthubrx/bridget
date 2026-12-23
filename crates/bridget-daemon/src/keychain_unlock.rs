//! Déverrouillage du trousseau d'un Mac distant.
//!
//! macOS garde un état de verrouillage distinct pour chaque connexion SSH : ouvrir le
//! trousseau dans l'une laisse la suivante verrouillée. Avec l'accord explicite de
//! l'utilisateur, son mot de passe est donc conservé sur le Mac concerné (fichier 0600)
//! et relu au début de chaque connexion de Bridget.
//!
//! Le mot de passe ne passe jamais dans un argument de processus, un journal ou le
//! registre. Il n'est pas conservé sur la machine qui pilote la flotte.

use std::process::{Command, Stdio};

use crate::accounts_connect::{valid_machine_id, wait_child_output_bounded};

const SSH_TIMEOUT_SECS: u64 = 25;
const MAX_PASSWORD_BYTES: usize = 1024;

/// Définitions communes. `security -i` lit ses commandes sur l'entrée standard, ce qui
/// fonctionne avec ou sans terminal et garde le mot de passe hors de la liste des processus.
/// Son code de sortie vaut 51 quand le mot de passe est faux.
macro_rules! shell_defs {
    () => {
        r#"_bk_db="$HOME/Library/Keychains/login.keychain-db"; _bk_pw="$HOME/.config/bridget/keychain-password"; _bk_open() { { printf 'unlock-keychain -p "'; tr -d '\n' < "$1" | sed 's/[\\"]/\\&/g'; printf '" "%s"\n' "$_bk_db"; } | security -i >/dev/null 2>&1; }; "#
    };
}

/// À placer en tête d'un script exécuté par SSH. Sans effet hors SSH (dans une session
/// graphique, `security` ouvrirait une fenêtre), hors macOS, sans mot de passe conservé
/// ou si le trousseau est déjà ouvert. Un mot de passe devenu faux est retiré.
pub(crate) const PRELUDE: &str = concat!(
    r#"if [ -n "${SSH_CONNECTION:-}" ] && [ -f "$HOME/.config/bridget/keychain-password" ] && [ "$(uname -s)" = "Darwin" ]; then "#,
    shell_defs!(),
    r#"if ! security show-keychain-info "$_bk_db" >/dev/null 2>&1; then _bk_open "$_bk_pw"; if [ "$?" -eq 51 ]; then rm -f "$_bk_pw"; fi; fi; fi; "#
);

/// Vérifie le mot de passe reçu sur l'entrée standard, puis le conserve.
const REMEMBER: &str = concat!(
    shell_defs!(),
    r#"IFS= read -r _bk_in || exit 64; [ -n "$_bk_in" ] || exit 64; "#,
    r#"[ "$(uname -s)" = "Darwin" ] && [ -f "$_bk_db" ] || exit 65; "#,
    // Un trousseau déjà ouvert accepterait n'importe quel mot de passe.
    r#"if security show-keychain-info "$_bk_db" >/dev/null 2>&1; then exit 66; fi; "#,
    r#"umask 077; mkdir -p "$HOME/.config/bridget" || exit 67; "#,
    r#"_bk_t=$(mktemp "$HOME/.config/bridget/.keychain-password.XXXXXX") || exit 67; trap 'rm -f "$_bk_t"' EXIT; "#,
    r#"printf '%s\n' "$_bk_in" > "$_bk_t" || exit 67; _bk_open "$_bk_t"; _bk_rc=$?; [ "$_bk_rc" -eq 0 ] || exit "$_bk_rc"; "#,
    r#"security show-keychain-info "$_bk_db" >/dev/null 2>&1 || exit 51; mv -f "$_bk_t" "$_bk_pw" || exit 67"#
);

const FORGET: &str = r#"[ ! -d "$HOME/.config/bridget" ] || find "$HOME/.config/bridget" -maxdepth 1 -type f \( -name keychain-password -o -name '.keychain-password.*' \) -exec rm -f {} + ; [ ! -e "$HOME/.config/bridget/keychain-password" ]"#;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Remembered {
    Saved,
    WrongPassword,
}

fn outcome(code: Option<i32>, machine: &str) -> Result<Remembered, String> {
    match code {
        Some(0) => Ok(Remembered::Saved),
        Some(51) => Ok(Remembered::WrongPassword),
        Some(64) => Err("mot de passe vide".into()),
        Some(65) => Err(format!(
            "aucun trousseau de session macOS trouvé sur {machine}"
        )),
        Some(66) => Err(format!(
            "le trousseau de {machine} est déjà ouvert : le mot de passe ne peut pas être vérifié, il n'a pas été conservé"
        )),
        Some(67) => Err(format!(
            "écriture impossible dans ~/.config/bridget sur {machine}"
        )),
        Some(255) => Err(format!("{machine} ne répond pas en SSH")),
        other => Err(format!(
            "déverrouillage non confirmé sur {machine} (code {other:?})"
        )),
    }
}

fn run(machine: &str, script: &str, input: Option<&[u8]>) -> Result<Option<i32>, String> {
    if !valid_machine_id(machine) {
        return Err("identifiant de machine invalide".into());
    }
    let child = Command::new("ssh")
        .args([
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=8",
            // Une connexion partagée pourrait déjà avoir ouvert le trousseau.
            "-o",
            "ControlPath=none",
            machine,
            script,
        ])
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("SSH vers {machine} impossible : {e}"))?;
    wait_child_output_bounded(child, input, SSH_TIMEOUT_SECS)
        .map(|out| out.status.code())
        .map_err(|e| format!("{machine} n'a pas confirmé : {e}"))
}

/// Une ligne sans caractère de contrôle, seule forme acceptée par `security -i`.
pub(crate) fn valid_password(password: &str) -> bool {
    !password.is_empty()
        && password.len() <= MAX_PASSWORD_BYTES
        && !password.chars().any(char::is_control)
}

/// Vérifie le mot de passe sur le Mac, puis l'y conserve.
pub(crate) fn remember(machine: &str, password: &str) -> Result<Remembered, String> {
    if !valid_password(password) {
        return Err("mot de passe vide ou illisible".into());
    }
    let line = format!("{password}\n");
    outcome(run(machine, REMEMBER, Some(line.as_bytes()))?, machine)
}

pub(crate) fn forget(machine: &str) -> Result<(), String> {
    match run(machine, FORGET, None)? {
        Some(0) => Ok(()),
        _ => Err(format!(
            "suppression non confirmée sur {machine}. Vérifiez que le Mac est allumé et joignable, puis recommencez."
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};

    /// Faux Mac : `uname` répond Darwin et `security` garde l'état ouvert dans un fichier.
    struct FakeMac(PathBuf);

    impl FakeMac {
        fn new(password: &str) -> Self {
            let root = std::env::temp_dir().join(format!("bkc-{}", uuid::Uuid::new_v4().simple()));
            std::fs::create_dir_all(root.join("bin")).unwrap();
            std::fs::create_dir_all(root.join("Library/Keychains")).unwrap();
            std::fs::write(root.join("Library/Keychains/login.keychain-db"), "").unwrap();
            let quoted = password.replace('\\', "\\\\").replace('"', "\\\"");
            std::fs::write(
                root.join("expected"),
                format!("unlock-keychain -p \"{quoted}\" "),
            )
            .unwrap();
            let mac = Self(root);
            mac.tool("uname", "echo Darwin");
            mac.tool(
                "security",
                r#"echo "$*" >> "$HOME/args"
case "$1" in
  show-keychain-info) [ -f "$HOME/open" ] || exit 36 ;;
  -i) IFS= read -r line; want=$(cat "$HOME/expected"; echo x); want=${want%x}
      if [ "$line" = "$want\"$HOME/Library/Keychains/login.keychain-db\"" ]; then : > "$HOME/open"; else exit 51; fi ;;
esac"#,
            );
            mac
        }
        fn tool(&self, name: &str, body: &str) {
            let path = self.0.join("bin").join(name);
            std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        fn saved(&self) -> PathBuf {
            self.0.join(".config/bridget/keychain-password")
        }
        fn new_connection(&self) {
            let _ = std::fs::remove_file(self.0.join("open"));
        }
        fn open(&self) -> bool {
            self.0.join("open").exists()
        }
        fn sh(&self, script: &str, input: &str) -> (Option<i32>, String) {
            self.run(script, input, "192.0.2.1 50000 192.0.2.2 22")
        }
        fn run(&self, script: &str, input: &str, ssh: &str) -> (Option<i32>, String) {
            let mut child = Command::new("/bin/sh")
                .args(["-c", script])
                .env("HOME", &self.0)
                .env("SSH_CONNECTION", ssh)
                .env(
                    "PATH",
                    format!("{}:/usr/bin:/bin", self.0.join("bin").display()),
                )
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            let _ = child.stdin.take().unwrap().write_all(input.as_bytes());
            let out = child.wait_with_output().unwrap();
            let text = String::from_utf8_lossy(&out.stdout).into_owned()
                + &String::from_utf8_lossy(&out.stderr);
            (out.status.code(), text)
        }
        fn leftovers(&self) -> usize {
            std::fs::read_dir(self.0.join(".config/bridget")).map_or(0, Iterator::count)
        }
    }

    impl Drop for FakeMac {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(Path::new(&self.0));
        }
    }

    #[test]
    fn saved_password_reopens_every_new_connection() {
        for password in [
            "simple",
            r#"a "b" \c $HOME `id`"#,
            "l'été à 5 €",
            " bords ",
            r"fin\",
        ] {
            let mac = FakeMac::new(password);
            let (code, text) = mac.sh(REMEMBER, &format!("{password}\n"));
            assert_eq!(outcome(code, "mac"), Ok(Remembered::Saved), "{password}");
            assert!(text.is_empty(), "aucune sortie : {text}");
            let mode = std::fs::metadata(mac.saved()).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
            assert_eq!(mac.leftovers(), 1);

            mac.new_connection();
            let (code, text) = mac.sh(&format!("{PRELUDE}echo suite"), "");
            assert_eq!((code, text.as_str()), (Some(0), "suite\n"));
            assert!(mac.open());
            // Jamais dans les arguments d'un processus.
            let args = std::fs::read_to_string(mac.0.join("args")).unwrap();
            assert!(!args.contains(password), "{args}");
        }
    }

    #[test]
    fn wrong_password_is_never_kept() {
        let mac = FakeMac::new("bon");
        let (code, _) = mac.sh(REMEMBER, "faux\n");
        assert_eq!(outcome(code, "mac"), Ok(Remembered::WrongPassword));
        assert_eq!(mac.leftovers(), 0);
        assert!(outcome(mac.sh(REMEMBER, "\n").0, "mac").is_err());
    }

    #[test]
    fn already_open_keychain_does_not_validate_a_password() {
        let mac = FakeMac::new("bon");
        std::fs::write(mac.0.join("open"), "").unwrap();
        assert!(outcome(mac.sh(REMEMBER, "faux\n").0, "mac").is_err());
        assert!(!mac.saved().exists());
    }

    #[test]
    fn outdated_password_is_dropped_and_forget_is_repeatable() {
        let mac = FakeMac::new("ancien");
        mac.sh(REMEMBER, "ancien\n");
        std::fs::write(mac.0.join("expected"), "unlock-keychain -p \"nouveau\" ").unwrap();
        mac.new_connection();
        assert_eq!(mac.sh(&format!("{PRELUDE}echo suite"), "").1, "suite\n");
        assert!(!mac.open() && !mac.saved().exists());
        mac.new_connection();
        mac.sh(REMEMBER, "nouveau\n");
        // Reste d'une écriture interrompue.
        std::fs::write(mac.0.join(".config/bridget/.keychain-password.abc123"), "x").unwrap();
        std::fs::write(mac.0.join(".config/bridget/agents.json"), "{}").unwrap();
        assert_eq!(mac.sh(FORGET, "").0, Some(0));
        assert_eq!(mac.leftovers(), 1, "seul le registre reste");
        assert_eq!(mac.sh(FORGET, "").0, Some(0));
    }

    #[test]
    fn prelude_leaves_other_systems_and_script_input_alone() {
        let mac = FakeMac::new("bon");
        mac.sh(REMEMBER, "bon\n");
        mac.new_connection();
        // Les sondes sont envoyées par `bash -s` : le préambule ne doit pas lire leur suite.
        let (_, text) = mac.sh(&format!("{PRELUDE}cat"), "suite du script");
        assert_eq!(text, "suite du script");
        mac.new_connection();
        mac.run(PRELUDE, "", "");
        assert!(!mac.open(), "hors SSH, aucune action");
        mac.tool("uname", "echo Linux");
        mac.sh(PRELUDE, "");
        assert!(!mac.open());
    }

    #[test]
    fn password_must_be_one_printable_line() {
        assert!(valid_password("à b\"c"));
        for bad in ["", "a\nb", "a\r", "a\0"] {
            assert!(!valid_password(bad));
        }
        assert!(!valid_password(&"a".repeat(MAX_PASSWORD_BYTES + 1)));
    }
}
