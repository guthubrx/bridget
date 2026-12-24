//! Lien entre un instantané Git et le seul checkout qui peut le reprendre.
use super::*;
use crate::delegation::WorkspaceSalvage;
use bridget_transport::fsutil::{read_bounded_regular, write_private_file_atomic};

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Proof {
    path: PathBuf,
    branch: String,
    reference: String,
    commit: String,
    restored: bool,
}

fn store(file: &Path, proof: &Proof) -> Result<(), String> {
    let bytes = serde_json::to_vec(proof).map_err(|e| e.to_string())?;
    write_private_file_atomic(file, &bytes).map_err(|e| e.to_string())
}

pub(crate) fn save_salvage(
    root: &Path,
    path: &Path,
    branch: &str,
    reference: &str,
    commit: &str,
) -> Result<(), String> {
    let marker = branch_marker(root, branch)?.with_extension("salvage");
    let proof = Proof {
        path: path.to_owned(),
        branch: branch.into(),
        reference: reference.into(),
        commit: commit.into(),
        restored: false,
    };
    store(&marker, &proof)
}

fn resolve(root: &Path, rev: &str) -> Result<Option<String>, String> {
    let out = capture_with_objects(
        root,
        &["rev-parse", "--verify", "--quiet", "--end-of-options", rev],
        READ_TIMEOUT,
        None,
        true,
    )?;
    if out.code == Some(1) {
        return Ok(None);
    }
    let id = out.complete()?;
    if !sha(&id) {
        return Err("workspace_path_unsafe".into());
    }
    Ok(Some(id))
}

fn apply(record: &WorkspaceRecord, commit: &str) -> Result<(), String> {
    let (admin, checkout) = report_anchor(record)?;
    let checked = |args: &[&str]| {
        capture_with_objects(
            &checkout,
            args,
            WORKTREE_ADD_TIMEOUT,
            Some((&admin, &checkout)),
            true,
        )?
        .complete()
    };
    let head = checked(&["rev-parse", "--verify", "--end-of-options", "HEAD"])?;
    if head
        != checked(&[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{commit}^1"),
        ])?
        || record.head_commit.as_deref() != Some(&head)
        || record.head_on_branch != Some(true)
        || !checked(&[
            "status",
            "--porcelain=v1",
            "--ignored",
            "--untracked-files=normal",
        ])?
        .is_empty()
    {
        return Err("base modifiée ou dossier occupé".into());
    }
    let staged = checked(&[
        "rev-parse",
        "--verify",
        "--end-of-options",
        &format!("{commit}^2"),
    ])?;
    checked(&["restore", "--source", commit, "--worktree", "--", "."])?;
    checked(&["restore", "--source", &staged, "--staged", "--", "."])?;
    Ok(())
}

pub(super) fn recover(
    mut record: WorkspaceRecord,
    created: bool,
) -> Result<WorkspaceRecord, String> {
    let root = Path::new(&record.toplevel);
    let path = Path::new(&record.path);
    let id = path
        .file_name()
        .and_then(|v| v.to_str())
        .ok_or("workspace_path_unsafe")?;
    let base = format!("refs/bridget-salvage/{id}");
    let marker = branch_marker(root, &record.branch)?.with_extension("salvage");
    record.salvage = None;
    let proof = match read_bounded_regular(&marker, 16384) {
        Ok(text) => serde_json::from_str::<Proof>(&text).map_err(|_| "workspace_path_unsafe")?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            // Les anciens instantanés ne prouvent ni le chemin ni la branche.
            if resolve(root, &base)?.is_some() {
                record.salvage = Some(WorkspaceSalvage {
                    reference: base,
                    restored: false,
                });
            }
            return Ok(record);
        }
        Err(_) => return Err("workspace_path_unsafe".into()),
    };
    if proof.branch != record.branch
        || proof.path != path
        || !sha(&proof.commit)
        || !valid_reference(&proof.reference, id)
    {
        return Err("workspace_path_unsafe".into());
    }
    if proof.restored {
        return Ok(record);
    }
    let mut notice = WorkspaceSalvage {
        reference: proof.reference.clone(),
        restored: false,
    };
    if resolve(root, &proof.reference)?.as_ref() != Some(&proof.commit) {
        return Err(format!(
            "workspace_path_unsafe: vérifier la sauvegarde {} (objet {})",
            proof.reference, proof.commit
        ));
    }
    if created && apply(&record, &proof.commit).is_ok() {
        // En cas d'échec de publication, la référence reste disponible
        // et le checkout déjà rempli ne sera jamais écrasé.
        store(
            &marker,
            &Proof {
                restored: true,
                ..proof
            },
        )?;
        record = report(&record)?;
        notice.restored = true;
    }
    record.salvage = Some(notice);
    Ok(record)
}

pub(crate) fn valid_reference(reference: &str, id: &str) -> bool {
    let base = format!("refs/bridget-salvage/{id}");
    id.len() == 8
        && id.bytes().all(|b| b.is_ascii_hexdigit())
        && (reference == base
            || reference
                .strip_prefix(&format!("{base}-"))
                .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())))
}
