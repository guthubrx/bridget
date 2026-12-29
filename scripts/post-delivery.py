#!/usr/bin/env python3
"""Hook post-livraison Bridget : notifications, propreté Git et nettoyage disque conservateur.

Exécutable directement ou invoqué en fin de `scripts/deploy-fleet.py` après activation
vérifiée sur la flotte.

Garanties strictes :
- Ne supprime jamais de fichiers non suivis, modifiés, ni de branches/worktrees non intégrés.
- N'interrompt aucun processus actif (`cargo`, `rustc`, binaires ouverts).
- Réveille explicitement les demandeurs en attente (`--notify-waiting` -> `--intent queue`)
  et conserve l'envoi passif (`--notify-info` -> `--intent information`) pour les avis simples.
- Effectue la rotation conservatrice des sauvegardes `bridget.db.before-*.bak` sur le maître
  en conservant toujours les N plus récentes (`--keep-db-backups`, défaut 3).
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import re
import time
from pathlib import Path
import shlex
import stat
import subprocess
import sys
import tempfile
from typing import Any


_build_spec = importlib.util.spec_from_file_location("bridget_build", Path(__file__).with_name("build.py"))
assert _build_spec and _build_spec.loader
build_cache = importlib.util.module_from_spec(_build_spec)
_build_spec.loader.exec_module(build_cache)


DEFAULT_KEEP_DB_BACKUPS = 3
DEFAULT_PACK_COMPACT_THRESHOLD = 12
DEFAULT_MASTER = "cartae"
DEFAULT_MASTER_REPO = "/home/moi/10.Scripts/64.bridget"


def format_bytes(num_bytes: int) -> str:
    if num_bytes < 1024:
        return f"{num_bytes} o"
    value = float(num_bytes)
    for unit in ("Kio", "Mio", "Gio", "Tio"):
        value /= 1024.0
        if value < 1024.0 or unit == "Tio":
            return f"{value:.2f} {unit}"
    return f"{num_bytes} o"


def dir_size_bytes(path: Path) -> int:
    total = 0
    if not path.exists():
        return 0
    if path.is_file() or path.is_symlink():
        try:
            return path.lstat().st_size
        except OSError:
            return 0
    for root, _dirs, files in os.walk(path, followlinks=False):
        for name in files:
            fp = Path(root) / name
            try:
                total += fp.lstat().st_size
            except OSError:
                pass
    return total


def run_cmd(
    argv: list[str],
    *,
    cwd: Path | None = None,
    timeout: int = 30,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        argv,
        cwd=str(cwd) if cwd else None,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def parse_worktree_list(porcelain: str) -> list[dict[str, str]]:
    entries: list[dict[str, str]] = []
    current: dict[str, str] = {}
    for line in porcelain.splitlines():
        if not line.strip():
            if current:
                entries.append(current)
                current = {}
            continue
        if line.startswith("worktree "):
            current["path"] = line[len("worktree ") :].strip()
        elif line.startswith("HEAD "):
            current["head"] = line[len("HEAD ") :].strip()
        elif line.startswith("branch "):
            current["branch"] = line[len("branch ") :].strip()
        elif line == "bare":
            current["bare"] = "true"
        elif line == "detached":
            current["detached"] = "true"
    if current:
        entries.append(current)
    return entries


FRESH_WORKTREE_SECS = 24 * 3600


def worktree_age_secs(path: Path) -> float:
    try:
        return time.time() - (path / ".git").lstat().st_mtime
    except OSError:
        return 0.0


def check_and_clean_local_git(
    repo_root: Path,
    *,
    main_branch: str = "main",
    prune_remotes: bool = True,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Vérifie l'alignement Git et nettoie uniquement branches/worktrees déjà intégrés."""
    report: dict[str, Any] = {
        "repo": str(repo_root),
        "branch": None,
        "head": None,
        "aligned_remotes": {},
        "untracked_or_dirty_preserved": [],
        "removed_branches": [],
        "preserved_branches": [],
        "removed_worktrees": [],
        "preserved_worktrees": [],
        "pruned_remotes": [],
    }

    head_res = run_cmd(["git", "rev-parse", "HEAD"], cwd=repo_root)
    if head_res.returncode == 0:
        report["head"] = head_res.stdout.strip()
    br_res = run_cmd(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd=repo_root)
    if br_res.returncode == 0:
        report["branch"] = br_res.stdout.strip()

    status_res = run_cmd(["git", "status", "--porcelain"], cwd=repo_root)
    if status_res.returncode == 0:
        dirty_lines = [line for line in status_res.stdout.splitlines() if line.strip()]
        report["untracked_or_dirty_preserved"] = dirty_lines

    remotes_res = run_cmd(["git", "remote"], cwd=repo_root)
    remotes = [r.strip() for r in remotes_res.stdout.splitlines() if r.strip()] if remotes_res.returncode == 0 else []
    for remote in remotes:
        if prune_remotes and not dry_run:
            prune_res = run_cmd(["git", "fetch", "--prune", remote], cwd=repo_root, timeout=60)
            if prune_res.returncode == 0:
                report["pruned_remotes"].append(remote)
        ref_res = run_cmd(["git", "rev-parse", f"{remote}/{main_branch}"], cwd=repo_root)
        if ref_res.returncode == 0:
            remote_sha = ref_res.stdout.strip()
            report["aligned_remotes"][f"{remote}/{main_branch}"] = (remote_sha == report["head"])

    # Worktrees auxiliaires : ne retirer que si propre, inactif et HEAD ancêtre de main.
    wt_res = run_cmd(["git", "worktree", "list", "--porcelain"], cwd=repo_root)
    repo_resolved = repo_root.resolve()
    checked_out_branches: set[str] = {main_branch}
    if wt_res.returncode == 0:
        for entry in parse_worktree_list(wt_res.stdout):
            wt_path = Path(entry.get("path", ""))
            wt_branch = entry.get("branch", "")
            if wt_branch.startswith("refs/heads/"):
                short_branch = wt_branch[len("refs/heads/") :]
            else:
                short_branch = ""
            if not wt_path.exists():
                continue
            if wt_path.resolve() == repo_resolved:
                if short_branch:
                    checked_out_branches.add(short_branch)
                continue
            wt_status = run_cmd(["git", "status", "--porcelain"], cwd=wt_path)
            if wt_status.returncode != 0 or wt_status.stdout.strip():
                report["preserved_worktrees"].append(
                    {"path": str(wt_path), "reason": "modifications_ou_non_suivis"}
                )
                if short_branch:
                    checked_out_branches.add(short_branch)
                continue
            wt_head = entry.get("head", "")
            anc = run_cmd(
                ["git", "merge-base", "--is-ancestor", wt_head, main_branch],
                cwd=repo_root,
            )
            if not wt_head or anc.returncode != 0:
                report["preserved_worktrees"].append(
                    {"path": str(wt_path), "reason": "non_integre_dans_main"}
                )
                if short_branch:
                    checked_out_branches.add(short_branch)
                continue
            # Sans commit, un dossier tout neuf ressemble à un travail intégré : le lot
            # vient d'être pris. Son fichier .git date de sa création.
            if worktree_age_secs(wt_path) < FRESH_WORKTREE_SECS:
                report["preserved_worktrees"].append(
                    {"path": str(wt_path), "reason": "cree_recemment"}
                )
                if short_branch:
                    checked_out_branches.add(short_branch)
                continue
            # Vérifier l'absence de processus ouvert dans le worktree.
            lsof_res = run_cmd(["lsof", "+D", str(wt_path)], timeout=10)
            if lsof_res.returncode == 0 and lsof_res.stdout.strip():
                report["preserved_worktrees"].append(
                    {"path": str(wt_path), "reason": "processus_actif"}
                )
                if short_branch:
                    checked_out_branches.add(short_branch)
                continue
            if dry_run:
                report["removed_worktrees"].append(f"[dry-run] {wt_path}")
            else:
                rm_res = run_cmd(["git", "worktree", "remove", str(wt_path)], cwd=repo_root)
                if rm_res.returncode == 0:
                    report["removed_worktrees"].append(str(wt_path))
                else:
                    report["preserved_worktrees"].append(
                        {"path": str(wt_path), "reason": f"echec_retrait:{rm_res.stderr.strip()}"}
                    )
                    if short_branch:
                        checked_out_branches.add(short_branch)

    # Branches locales : ne retirer que celles strictement fusionnées dans main et non actives.
    merged_res = run_cmd(
        ["git", "for-each-ref", "--format=%(refname:short)", f"--merged={main_branch}", "refs/heads"],
        cwd=repo_root,
    )
    merged_branches = (
        [b.strip() for b in merged_res.stdout.splitlines() if b.strip()]
        if merged_res.returncode == 0
        else []
    )
    all_res = run_cmd(
        ["git", "for-each-ref", "--format=%(refname:short)", "refs/heads"],
        cwd=repo_root,
    )
    all_branches = (
        [b.strip() for b in all_res.stdout.splitlines() if b.strip()]
        if all_res.returncode == 0
        else []
    )
    common = run_cmd(["git", "rev-parse", "--git-common-dir"], cwd=repo_root)
    for branch in all_branches:
        if branch == main_branch:
            continue
        if branch in checked_out_branches:
            report["preserved_branches"].append({"branch": branch, "reason": "worktree_actif"})
            continue
        if common.returncode or retained_branch(repo_root / common.stdout.strip(), branch):
            report["preserved_branches"].append({"branch": branch, "reason": "reprise_conversation"})
            continue
        if branch in merged_branches:
            if dry_run:
                report["removed_branches"].append(f"[dry-run] {branch}")
            else:
                del_res = run_cmd(["git", "branch", "-d", branch], cwd=repo_root)
                if del_res.returncode == 0:
                    report["removed_branches"].append(branch)
                else:
                    report["preserved_branches"].append(
                        {"branch": branch, "reason": del_res.stderr.strip()}
                    )
        else:
            report["preserved_branches"].append({"branch": branch, "reason": "non_fusionnee"})

    if not dry_run and not common.returncode:
        directory = repo_root / common.stdout.strip() / "bridget-resume"
        if not directory.is_symlink() and directory.is_dir():
            # Relire les noms complets après les suppressions, même en cas de tag homonyme.
            refs = run_cmd(["git", "for-each-ref", "--format=%(refname:strip=2)", "refs/heads"], cwd=repo_root)
            if refs.returncode == 0:
                live = {hashlib.sha256(b.encode()).hexdigest() for b in refs.stdout.splitlines()}
                try:
                    for marker in directory.iterdir():
                        if marker.name in live or not re.fullmatch(r"[a-f0-9]{64}", marker.name):
                            continue
                        if not marker.is_symlink() and marker.is_file() and not retained_marker(marker):
                            marker.unlink(missing_ok=True)
                except OSError as error:
                    print(f"[post-delivery] Nettoyage des marqueurs incomplet ({error})", file=sys.stderr)
    return report


def retained_branch(common: Path, branch: str) -> bool:
    """Même clé et rétention que workspace_git et native_session."""
    directory = common / "bridget-resume"
    marker = directory / hashlib.sha256(branch.encode()).hexdigest()
    return directory.is_symlink() or marker.is_symlink() or retained_marker(marker)


def retained_marker(marker: Path) -> bool:
    try:
        duration = int(marker.read_text(encoding="ascii"))
        return duration < 86400 or time.time() - marker.stat().st_mtime <= duration
    except FileNotFoundError:
        return False
    except (OSError, ValueError):
        return True


def sync_master_repo(
    master_ssh: str,
    master_repo: str,
    *,
    main_branch: str = "main",
    dry_run: bool = False,
) -> dict[str, Any]:
    """Synchronise en fast-forward le checkout principal sur le maître si propre."""
    if dry_run:
        return {"host": master_ssh, "repo": master_repo, "status": "dry_run"}
    script = f"""
set -e
cd {shlex.quote(master_repo)}
dirty=$(git status --porcelain)
if [ -n "$dirty" ]; then
  echo "DIRTY"
  exit 0
fi
git fetch --prune origin
git checkout {shlex.quote(main_branch)} >/dev/null 2>&1
git pull --ff-only origin {shlex.quote(main_branch)}
echo "HEAD:$(git rev-parse HEAD)"
"""
    res = subprocess.run(
        ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", master_ssh, "bash", "-s"],
        input=script,
        capture_output=True,
        text=True,
        timeout=45,
    )
    if res.returncode != 0:
        return {
            "host": master_ssh,
            "repo": master_repo,
            "status": "error",
            "error": (res.stderr or res.stdout).strip(),
        }
    lines = res.stdout.splitlines()
    if "DIRTY" in lines:
        return {"host": master_ssh, "repo": master_repo, "status": "preserved_dirty"}
    head = next((l.split(":", 1)[1] for l in lines if l.startswith("HEAD:")), None)
    return {"host": master_ssh, "repo": master_repo, "status": "synced", "head": head}


def rotate_db_backups_in_dir(
    cache_dir: Path,
    keep: int = DEFAULT_KEEP_DB_BACKUPS,
    *,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Conserve les `keep` sauvegardes `bridget.db.before-*.bak{,.zst,.gz}` les plus récentes."""
    keep = max(1, keep)
    candidates = sorted(
        (
            p for p in cache_dir.iterdir()
            if p.is_file() and not p.is_symlink()
            and p.name.startswith("bridget.db.before-")
            and (p.name.endswith(".bak") or p.name.endswith(".bak.zst") or p.name.endswith(".bak.gz"))
        ),
        key=lambda p: (p.stat().st_mtime, p.name),
        reverse=True,
    )
    kept = candidates[:keep]
    to_remove = candidates[keep:]
    freed = 0
    removed_names: list[str] = []
    for path in to_remove:
        try:
            size = path.stat().st_size
        except OSError:
            size = 0
        if not dry_run:
            path.unlink(missing_ok=True)
        freed += size
        removed_names.append(path.name)
    return {
        "kept": [p.name for p in kept],
        "removed": removed_names,
        "freed_bytes": freed,
        "freed_human": format_bytes(freed),
    }


def rotate_master_db_backups(
    master_ssh: str,
    *,
    keep: int = DEFAULT_KEEP_DB_BACKUPS,
    dry_run: bool = False,
) -> dict[str, Any]:
    keep = max(1, keep)
    py_script = f"""
import json, os
from pathlib import Path
cache_dir = Path.home() / ".cache" / "bridget-core"
keep = {keep}
dry_run = {bool(dry_run)!r}
candidates = sorted(
    (
        p for p in cache_dir.iterdir()
        if p.is_file() and not p.is_symlink()
        and p.name.startswith("bridget.db.before-")
        and (p.name.endswith(".bak") or p.name.endswith(".bak.zst") or p.name.endswith(".bak.gz"))
    ),
    key=lambda p: (p.stat().st_mtime, p.name),
    reverse=True,
)
kept = candidates[:keep]
to_remove = candidates[keep:]
freed = 0
removed = []
for p in to_remove:
    sz = p.stat().st_size
    if not dry_run:
        p.unlink(missing_ok=True)
    freed += sz
    removed.append(p.name)
print(json.dumps({{"kept": [p.name for p in kept], "removed": removed, "freed_bytes": freed}}))
"""
    res = subprocess.run(
        ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", master_ssh, "python3", "-"],
        input=py_script,
        capture_output=True,
        text=True,
        timeout=30,
    )
    if res.returncode != 0:
        return {"host": master_ssh, "status": "error", "error": (res.stderr or res.stdout).strip(), "freed_bytes": 0}
    data = json.loads(res.stdout.strip())
    data["host"] = master_ssh
    data["status"] = "dry_run" if dry_run else "rotated"
    data["freed_human"] = format_bytes(int(data.get("freed_bytes", 0)))
    return data


def compact_project_packs_in_dir(
    projects_dir: Path,
    threshold: int = DEFAULT_PACK_COMPACT_THRESHOLD,
    *,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Compacte sans perte (`git repack -A -d -q`) les dépôts gérés qui dépassent `threshold` packs."""
    threshold = max(2, threshold)
    compacted: list[dict[str, Any]] = []
    freed = 0
    if not projects_dir.is_dir():
        return {"compacted": [], "freed_bytes": 0, "freed_human": format_bytes(0)}
    for project in sorted(projects_dir.iterdir()):
        if not project.is_dir() or project.is_symlink():
            continue
        for rel_repo, rel_pack in (
            (Path("repository"), Path("repository/.git/objects/pack")),
            (Path("mirror.git"), Path("mirror.git/objects/pack")),
        ):
            repo_dir = project / rel_repo
            pack_dir = project / rel_pack
            if not repo_dir.is_dir() or repo_dir.is_symlink() or not pack_dir.is_dir() or pack_dir.is_symlink():
                continue
            packs = [p for p in pack_dir.iterdir() if p.is_file() and p.name.endswith(".pack")]
            if len(packs) < threshold:
                continue
            before = dir_size_bytes(pack_dir)
            entry: dict[str, Any] = {
                "repo": str(repo_dir),
                "packs_before": len(packs),
                "bytes_before": before,
            }
            if dry_run:
                entry["status"] = "dry_run"
                compacted.append(entry)
                continue
            res = run_cmd(
                [
                    "git",
                    "-c",
                    "gc.auto=0",
                    "-c",
                    "maintenance.auto=false",
                    "-C",
                    str(repo_dir),
                    "repack",
                    "-A",
                    "-d",
                    "-q",
                ],
                timeout=120,
            )
            after = dir_size_bytes(pack_dir)
            packs_after = len([p for p in pack_dir.iterdir() if p.is_file() and p.name.endswith(".pack")])
            delta = max(0, before - after)
            entry["status"] = "compacted" if res.returncode == 0 else "error"
            entry["packs_after"] = packs_after
            entry["bytes_after"] = after
            entry["freed_bytes"] = delta
            if res.returncode != 0:
                entry["error"] = (res.stderr or res.stdout).strip()
            freed += delta
            compacted.append(entry)
    return {
        "compacted": compacted,
        "freed_bytes": freed,
        "freed_human": format_bytes(freed),
    }


def prune_master_ephemeral_traces(
    master_ssh: str,
    *,
    min_age_hours: int = 48,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Purge conservatrice sur le maître des traces Antigravity (> 48 h, si aucun processus agy actif) et rotation des anciennes versions bridget-desktop (active + 1 retour)."""
    py_script = f"""
import json, os, re, shutil, subprocess, time
from pathlib import Path

home = Path.home()
now = time.time()
cutoff = now - {max(24, int(min_age_hours))} * 3600
dry_run = {bool(dry_run)!r}
freed = 0
removed = []
preserved = []

def dir_size(p: Path) -> int:
    total = 0
    for root, _dirs, files in os.walk(p):
        for name in files:
            try:
                total += os.lstat(os.path.join(root, name)).st_size
            except OSError:
                pass
    return total

# 1. Traces éphémères brain/ et conversations/ d'Antigravity > 48 h (aucun identifiant ni config touché)
def has_active_antigravity() -> bool:
    self_pids = {{os.getpid(), os.getppid()}}
    proc_root = Path("/proc")
    if proc_root.is_dir():
        for entry in proc_root.iterdir():
            if not entry.name.isdigit():
                continue
            pid = int(entry.name)
            if pid in self_pids:
                continue
            try:
                raw = (entry / "cmdline").read_bytes()
            except OSError:
                continue
            if not raw:
                continue
            argv0 = raw.split(b"\\x00", 1)[0].decode("utf-8", "ignore").lower()
            full = raw.replace(b"\\x00", b" ").decode("utf-8", "ignore").lower()
            if "antigravity" in argv0 or argv0.endswith("/agy") or argv0 == "agy" or "antigravity-acp" in full:
                return True
        return False
    return subprocess.run(["pgrep", "-f", "[a]ntigravity-acp|[a]ntigravity/"], capture_output=True).returncode == 0

agy_active = has_active_antigravity()
if agy_active:
    preserved.append({{"path": "provider-accounts/*/antigravity-bridget", "reason": "processus_antigravity_actif"}})
else:
    accounts = home / ".cache" / "bridget-core" / "provider-accounts"
    if accounts.is_dir():
        for root in accounts.glob("*/antigravity/antigravity-bridget"):
            for sub in ("brain", "conversations"):
                sub_dir = root / sub
                if not sub_dir.is_dir() or sub_dir.is_symlink():
                    continue
                for entry in sorted(sub_dir.iterdir()):
                    try:
                        st = entry.lstat()
                    except OSError:
                        continue
                    if st.st_mtime >= cutoff:
                        continue
                    sz = dir_size(entry) if entry.is_dir() and not entry.is_symlink() else st.st_size
                    if not dry_run:
                        if entry.is_dir() and not entry.is_symlink():
                            shutil.rmtree(entry, ignore_errors=True)
                        else:
                            entry.unlink(missing_ok=True)
                    freed += sz
                    removed.append(str(entry))

# 2. Rotation des anciennes versions bridget-desktop/versions (garder version active ExecStart + 1 retour le plus récent)
versions_dir = home / ".local" / "share" / "bridget-desktop" / "versions"
unit_file = home / ".config" / "systemd" / "user" / "bridget-desktop.service"
active_ver = None
if unit_file.is_file():
    m = re.search(r"/versions/([^/]+)/app/main/server\\.mjs", unit_file.read_text(errors="replace"))
    if m:
        active_ver = m.group(1)
if versions_dir.is_dir() and active_ver:
    candidates = []
    for entry in versions_dir.iterdir():
        if entry.is_dir() and not entry.is_symlink() and entry.name.startswith("1.4."):
            try:
                candidates.append((entry.stat().st_mtime, entry))
            except OSError:
                pass
    candidates.sort(key=lambda item: item[0], reverse=True)
    kept_rollback = None
    for _mtime, entry in candidates:
        if entry.name == active_ver:
            continue
        if kept_rollback is None:
            kept_rollback = entry.name
            continue
        sz = dir_size(entry)
        if not dry_run:
            shutil.rmtree(entry, ignore_errors=True)
        freed += sz
        removed.append(str(entry))

print(json.dumps({{"ok": True, "freed_bytes": freed, "removed_count": len(removed), "preserved": preserved}}))
"""
    res = run_cmd(["ssh", "-o", "ConnectTimeout=10", master_ssh, "python3", "-c", py_script], timeout=60)
    if res.returncode != 0:
        return {"ok": False, "error": res.stderr.strip()[:240], "freed_bytes": 0}
    try:
        return json.loads(res.stdout.strip().splitlines()[-1])
    except Exception:
        return {"ok": False, "error": "sortie_json_invalide", "freed_bytes": 0}


def clean_master_legacy_binaries(
    master_ssh: str,
    *,
    min_age_days: int = 7,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Purge sur le maître les anciennes copies binaires mortes (> min_age_days) hors version active et rollback."""
    py_script = f"""
import json, os, time
from pathlib import Path
home = Path.home()
now = time.time()
min_age = {max(1, int(min_age_days))} * 86400
dry_run = {bool(dry_run)!r}

protected = set()
bin_link = home / ".local" / "bin" / "bridget"
if bin_link.exists() or bin_link.is_symlink():
    try:
        protected.add(str(bin_link.resolve()))
    except OSError:
        pass
state_file = home / ".cache" / "bridget-core" / "update-host-state.json"
if state_file.is_file():
    try:
        st = json.loads(state_file.read_text())
        for key in ("active", "rollback"):
            val = st.get(key)
            if isinstance(val, str) and val:
                protected.add(str(Path(val).resolve()))
            elif isinstance(val, dict) and val.get("binary"):
                protected.add(str(Path(val["binary"]).resolve()))
    except Exception:
        pass

open_exes = set()
proc_dir = Path("/proc")
if proc_dir.is_dir():
    for entry in proc_dir.iterdir():
        if entry.name.isdigit():
            try:
                open_exes.add(str((entry / "exe").resolve()))
            except OSError:
                pass

candidates = []
legacy_lib = home / ".local" / "lib" / "bridget"
if legacy_lib.is_dir() and not legacy_lib.is_symlink():
    for p in sorted(legacy_lib.iterdir()):
        if p.is_file() and not p.is_symlink() and p.name.startswith("bridget-"):
            candidates.append(p)
local_bin = home / ".local" / "bin"
if local_bin.is_dir():
    for p in sorted(local_bin.iterdir()):
        if p.is_file() and not p.is_symlink() and any(
            p.name.startswith(prefix)
            for prefix in ("bridget.avant-", "bridget.before-", "bridget.backup-", "bridget.pre-", "bridget.spec")
        ):
            candidates.append(p)

freed = 0
removed = []
for p in candidates:
    try:
        rp = str(p.resolve())
        st = p.stat()
    except OSError:
        continue
    if rp in protected or rp in open_exes:
        continue
    if (now - st.st_mtime) < min_age:
        continue
    if not dry_run:
        try:
            p.unlink()
        except OSError:
            continue
    freed += st.st_size
    removed.append(str(p))

print(json.dumps({{"removed_count": len(removed), "freed_bytes": freed}}))
"""
    res = subprocess.run(
        ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", master_ssh, "python3", "-"],
        input=py_script,
        capture_output=True,
        text=True,
        timeout=30,
    )
    if res.returncode != 0:
        return {"host": master_ssh, "status": "error", "error": (res.stderr or res.stdout).strip(), "freed_bytes": 0}
    data = json.loads(res.stdout.strip())
    data["host"] = master_ssh
    data["status"] = "dry_run" if dry_run else "cleaned"
    data["freed_human"] = format_bytes(int(data.get("freed_bytes", 0)))
    return data


def compact_master_project_packs(
    master_ssh: str,
    *,
    threshold: int = DEFAULT_PACK_COMPACT_THRESHOLD,
    dry_run: bool = False,
) -> dict[str, Any]:
    threshold = max(2, threshold)
    py_script = f"""
import json, subprocess
from pathlib import Path
projects_dir = Path.home() / ".local" / "share" / "bridget-projects"
threshold = {threshold}
dry_run = {bool(dry_run)!r}
compacted = []
freed = 0
def pack_bytes(d):
    return sum(p.stat().st_size for p in d.iterdir() if p.is_file())
if projects_dir.is_dir():
    for project in sorted(projects_dir.iterdir()):
        if not project.is_dir() or project.is_symlink():
            continue
        for rel_repo, rel_pack in (("repository", "repository/.git/objects/pack"), ("mirror.git", "mirror.git/objects/pack")):
            repo_dir = project / rel_repo
            pack_dir = project / rel_pack
            if not repo_dir.is_dir() or repo_dir.is_symlink() or not pack_dir.is_dir() or pack_dir.is_symlink():
                continue
            packs = [p for p in pack_dir.iterdir() if p.is_file() and p.name.endswith(".pack")]
            if len(packs) < threshold:
                continue
            before = pack_bytes(pack_dir)
            entry = {{"repo": str(repo_dir), "packs_before": len(packs), "bytes_before": before}}
            if dry_run:
                entry["status"] = "dry_run"
                compacted.append(entry)
                continue
            res = subprocess.run(
                ["git", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-C", str(repo_dir), "repack", "-A", "-d", "-q"],
                capture_output=True, text=True, timeout=120
            )
            after = pack_bytes(pack_dir)
            packs_after = len([p for p in pack_dir.iterdir() if p.is_file() and p.name.endswith(".pack")])
            delta = max(0, before - after)
            entry["status"] = "compacted" if res.returncode == 0 else "error"
            entry["packs_after"] = packs_after
            entry["bytes_after"] = after
            entry["freed_bytes"] = delta
            freed += delta
            compacted.append(entry)
print(json.dumps({{"compacted": compacted, "freed_bytes": freed}}))
"""
    res = subprocess.run(
        ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", master_ssh, "python3", "-"],
        input=py_script,
        capture_output=True,
        text=True,
        timeout=180,
    )
    if res.returncode != 0:
        return {"host": master_ssh, "status": "error", "error": (res.stderr or res.stdout).strip(), "freed_bytes": 0}
    data = json.loads(res.stdout.strip())
    data["host"] = master_ssh
    data["status"] = "dry_run" if dry_run else "ok"
    data["freed_human"] = format_bytes(int(data.get("freed_bytes", 0)))
    return data


def clean_local_reproducible_caches(
    repo_root: Path,
    *,
    clean_target: bool = False,
    temp_bin_paths: list[Path] | None = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Ne retirer que les intermédiaires reconnus, inactifs et de cette livraison."""
    freed = 0
    removed: list[str] = []
    preserved: list[dict[str, str]] = []
    root = repo_root.resolve(strict=True)
    target = root / "target"
    if target.is_symlink() or target.exists():
        reason = "intermediaires_conserves"
        if clean_target and build_cache.plain_dir(target):
            try:
                # Même budget, mêmes verrous et même observation que lors du build.
                # Le dossier, les exécutables et les preuves restent en place.
                size = build_cache.prune(root, 0, 0, dry_run=dry_run, only=target)
                freed += size
                if size:
                    reason = "intermediaires_seuls"
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
                reason = "observation_incomplete"
        preserved.append({"path": str(target), "reason": reason})

    # Le préfixe d'un fichier temporaire ne prouve pas qu'il appartient à ce lot.
    # Un chemin fourni explicitement ne doit jamais faire suivre un lien.
    tmp = Path(tempfile.gettempdir())
    candidates = set()
    for path in temp_bin_paths or []:
        if path.parent in (tmp, tmp.resolve()) and path.name.startswith(("bridget-linux-", "bridget-macos-")):
            candidates.add(tmp.resolve() / path.name)
    scripts = root / "scripts"
    if build_cache.plain_dir(scripts):
        for folder in scripts.rglob("__pycache__"):
            if build_cache.plain_dir(folder):
                candidates.update(p for p in folder.glob("*.pyc")
                                  if re.fullmatch(r".+\.cpython-\d+(?:\.opt-\d+)?\.pyc", p.name)
                                  and (folder.parent / (p.name.split(".cpython-")[0] + ".py")).is_file())

    snapshots = {}
    for path in sorted(candidates):
        try:
            info = path.lstat()
            if stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_nlink == 1:
                snapshots[path] = info
                continue
        except OSError:
            pass
        preserved.append({"path": str(path), "reason": "fichier_non_verifie"})
    busy = build_cache.busy_paths(tuple(snapshots)) if snapshots else []
    for path, before in snapshots.items():
        reason = "observation_incomplete"
        if busy is not None:
            reason = "fichier_utilise"
            if path not in busy:
                try:
                    current = path.lstat()
                    if (os.path.samestat(before, current) and before.st_ctime_ns == current.st_ctime_ns
                            and path.resolve() == path):
                        if not dry_run:
                            path.unlink()
                        freed += before.st_size
                        removed.append(str(path))
                        continue
                    reason = "fichier_modifie"
                except OSError:
                    reason = "fichier_indisponible"
        preserved.append({"path": str(path), "reason": reason})

    return {
        "removed": [] if dry_run else removed,
        "preserved": preserved,
        "freed_bytes": 0 if dry_run else freed,
        "freed_human": format_bytes(0 if dry_run else freed),
        "eligible_bytes": freed,
    }


def build_notify_command(
    agent_id: str,
    message: str,
    *,
    wake: bool,
    cross_project_reason: str | None = None,
    bridget_bin: str = "bridget",
) -> list[str]:
    intent = "queue" if wake else "information"
    argv = [bridget_bin, "send", "--to", agent_id, "--intent", intent]
    if cross_project_reason:
        argv.extend(["--cross-project-reason", cross_project_reason])
    argv.extend(["--", message])
    return argv


def send_notifications(
    *,
    waiting_agents: list[str],
    info_agents: list[str],
    message: str | None,
    reason: str | None,
    no_notify_needed: bool = False,
    bridget_bin: str = "bridget",
    dry_run: bool = False,
) -> dict[str, Any]:
    results: list[dict[str, Any]] = []
    targets: list[tuple[str, bool]] = [(aid, True) for aid in waiting_agents] + [
        (aid, False) for aid in info_agents
    ]
    if not targets:
        return {
            "sent": [],
            "reminder": None
            if no_notify_needed
            else "Aucun destinataire notifié : vérifiez si un agent attendait cette livraison (--notify-waiting <UUID> pour réveil ou --notify-info <UUID> pour avis passif).",
        }
    if not message or not message.strip():
        raise ValueError("--notify-message est requis lorsque --notify-waiting ou --notify-info est fourni.")

    for agent_id, wake in targets:
        argv = build_notify_command(
            agent_id,
            message.strip(),
            wake=wake,
            cross_project_reason=reason,
            bridget_bin=bridget_bin,
        )
        if dry_run:
            results.append({"to": agent_id, "intent": "queue" if wake else "information", "status": "dry_run", "argv": argv})
            continue
        res = run_cmd(argv, timeout=30)
        results.append(
            {
                "to": agent_id,
                "intent": "queue" if wake else "information",
                "status": "sent" if res.returncode == 0 else "error",
                "output": (res.stdout or res.stderr).strip(),
            }
        )
    return {"sent": results, "reminder": None}


def run_post_delivery(
    *,
    repo_root: Path,
    build_name: str | None = None,
    master_ssh: str | None = DEFAULT_MASTER,
    master_repo: str | None = DEFAULT_MASTER_REPO,
    keep_db_backups: int = DEFAULT_KEEP_DB_BACKUPS,
    clean_target: bool = False,
    temp_bin_paths: list[Path] | None = None,
    waiting_agents: list[str] | None = None,
    info_agents: list[str] | None = None,
    notify_message: str | None = None,
    notify_reason: str | None = None,
    no_notify_needed: bool = False,
    dry_run: bool = False,
) -> dict[str, Any]:
    master_git = (
        sync_master_repo(master_ssh, master_repo, dry_run=dry_run)
        if master_ssh and master_repo
        else None
    )
    if master_ssh and master_repo and not dry_run and (master_git or {}).get("status") != "synced":
        return {
            "build_name": build_name, "dry_run": False, "status": "incomplete",
            "git_local": {}, "git_master": master_git, "total_freed_bytes": 0,
            "total_freed_human": format_bytes(0),
            "notifications": {"sent": [], "reminder": "Synchronisation du maître non confirmée. Aucun avis envoyé."},
        }
    git_report = check_and_clean_local_git(repo_root, dry_run=dry_run)
    local_cleanup = clean_local_reproducible_caches(
        repo_root,
        clean_target=clean_target,
        temp_bin_paths=temp_bin_paths,
        dry_run=dry_run,
    )
    master_backups = (
        rotate_master_db_backups(master_ssh, keep=keep_db_backups, dry_run=dry_run)
        if master_ssh
        else None
    )
    master_legacy_bins = (
        clean_master_legacy_binaries(master_ssh, dry_run=dry_run)
        if master_ssh
        else None
    )
    master_project_packs = (
        compact_master_project_packs(master_ssh, dry_run=dry_run)
        if master_ssh
        else None
    )
    master_ephemeral_traces = (
        prune_master_ephemeral_traces(master_ssh, dry_run=dry_run)
        if master_ssh
        else None
    )
    notifications = send_notifications(
        waiting_agents=waiting_agents or [],
        info_agents=info_agents or [],
        message=notify_message,
        reason=notify_reason,
        no_notify_needed=no_notify_needed,
        dry_run=dry_run,
    )
    total_freed = (
        int(local_cleanup.get("freed_bytes", 0))
        + int((master_backups or {}).get("freed_bytes", 0))
        + int((master_legacy_bins or {}).get("freed_bytes", 0))
        + int((master_project_packs or {}).get("freed_bytes", 0))
        + int((master_ephemeral_traces or {}).get("freed_bytes", 0))
    )
    return {
        "build_name": build_name,
        "dry_run": dry_run,
        "git_local": git_report,
        "git_master": master_git,
        "cleanup_local": local_cleanup,
        "cleanup_master_db_backups": master_backups,
        "cleanup_master_legacy_binaries": master_legacy_bins,
        "cleanup_master_project_packs": master_project_packs,
        "cleanup_master_ephemeral_traces": master_ephemeral_traces,
        "total_freed_bytes": total_freed,
        "total_freed_human": format_bytes(total_freed),
        "notifications": notifications,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--build-name", default=None)
    parser.add_argument("--master", default=DEFAULT_MASTER)
    parser.add_argument("--master-repo", default=DEFAULT_MASTER_REPO)
    parser.add_argument("--skip-master", action="store_true")
    parser.add_argument("--keep-db-backups", type=int, default=DEFAULT_KEEP_DB_BACKUPS)
    parser.add_argument("--clean-target", action="store_true", help="Retirer les intermédiaires Cargo locaux vérifiés et inactifs")
    parser.add_argument("--notify-waiting", action="append", default=[], help="UUID d'un agent en attente (envoi --intent queue avec réveil)")
    parser.add_argument("--notify-info", action="append", default=[], help="UUID d'un agent à informer sans réveil (--intent information)")
    parser.add_argument("--notify-message", default=None)
    parser.add_argument("--notify-reason", default=None)
    parser.add_argument("--no-notify-needed", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)

    report = run_post_delivery(
        repo_root=args.repo,
        build_name=args.build_name,
        master_ssh=None if args.skip_master else args.master,
        master_repo=None if args.skip_master else args.master_repo,
        keep_db_backups=args.keep_db_backups,
        clean_target=args.clean_target,
        waiting_agents=args.notify_waiting,
        info_agents=args.notify_info,
        notify_message=args.notify_message,
        notify_reason=args.notify_reason,
        no_notify_needed=args.no_notify_needed,
        dry_run=args.dry_run,
    )
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"[post-delivery] head={report['git_local'].get('head')} freed={report['total_freed_human']}")
        if report["notifications"].get("reminder"):
            print(f"  [RAPPEL] {report['notifications']['reminder']}")
        for item in report["notifications"].get("sent", []):
            print(f"  NOTIF -> {item['to']} ({item['intent']}): {item['status']}")
    notif_errors = [n for n in report["notifications"].get("sent", []) if n.get("status") == "error"]
    return 1 if notif_errors or report.get("status") == "incomplete" else 0


if __name__ == "__main__":
    sys.exit(main())
