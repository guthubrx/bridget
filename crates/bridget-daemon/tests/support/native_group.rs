//! Nettoyage des seuls groupes natifs dont le test a conservé le marqueur.
use bridget_daemon::managed_process::{
    ManagedMarker, group_exists, process_birth, process_matches_live, signal_group, wait_group_gone,
};
use std::{path::Path, process::Command, thread, time::Duration};

fn matches_binary(command: &str, binary: &str) -> bool {
    command
        .strip_prefix(binary)
        .is_some_and(|args| args.is_empty() || args.starts_with(char::is_whitespace))
}

fn identified(success: bool, command: &str, variants: &[&str]) -> bool {
    let command = command.trim();
    success
        && !command.to_lowercase().contains("firefox")
        && (matches_binary(command, env!("CARGO_BIN_EXE_bridget"))
            || variants.iter().any(|key| {
                std::env::var(key).ok().is_some_and(|path| {
                    Path::new(&path).is_absolute()
                        && Path::new(&path).is_file()
                        && matches_binary(command, &path)
                })
            }))
}

pub fn stop(markers: &[ManagedMarker], variants: &[&str]) {
    for marker in markers {
        let pgid = marker.pgid;
        if !group_exists(pgid).unwrap() {
            continue;
        }
        // Un PID recyclé ne relève plus de ce test. Si le chef est déjà
        // sorti, il reste à vérifier que ses descendants ont aussi fini.
        let mut signalled = false;
        if let Ok(birth) = process_birth(pgid) {
            if birth != marker.birth {
                continue;
            }
            let observed = Command::new("/bin/ps")
                .args(["-ww", "-p", &pgid.to_string(), "-o", "command="])
                .output()
                .unwrap();
            // Pendant la sortie, ps peut ne plus voir la commande ou ne
            // montrer que [bridget] alors que la naissance est encore lisible.
            if identified(
                observed.status.success(),
                &String::from_utf8_lossy(&observed.stdout),
                variants,
            ) && matches!(process_matches_live(pgid, birth), Ok(true))
            {
                signal_group(pgid, libc::SIGTERM).unwrap();
                signalled = true;
            }
        }
        let gone =
            wait_group_gone(pgid, Duration::from_secs(6), Duration::from_millis(20)).unwrap();
        if !thread::panicking() {
            assert!(
                gone,
                "groupe natif isolé encore présent : {pgid}, signal envoyé : {signalled}"
            );
        }
    }
}

#[test]
fn only_signal_identified_fixture_commands() {
    let binary = env!("CARGO_BIN_EXE_bridget");
    assert!(identified(true, &format!("  {binary} daemon\n"), &[]));
    assert!(!identified(false, binary, &[]));
    for command in [
        "",
        "  \n",
        "[bridget]",
        " [bridget] <defunct>",
        "/bin/other",
    ] {
        assert!(!identified(true, command, &[]));
    }
    for command in [
        format!("{binary}-other"),
        format!("other {binary}"),
        format!("{binary} Firefox"),
    ] {
        assert!(!identified(true, &command, &[]));
    }
}
