#!/usr/bin/env python3
"""Synchronise les skills marquées `portable: true` du Mac vers les machines de la flotte.

Source : ~/.agents/skills du Mac (liens suivis). Une skill est portable si son
en-tête SKILL.md contient la ligne `portable: true`.

Cibles : machines actives du registre maître (agents.json de cartae), selon le
réglage ~/.config/bridget/skills-sync.json :
  {"default": "auto", "machines": {"ines": "off"}}
« auto » synchronise, « off » n'envoie rien. Sans réglage explicite, une machine
dont le compte n'est pas « moi » (machine partagée) reste à « off ».

Sur chaque cible : copie figée sous ~/.local/share/bridget-skills/releases/<empreinte>,
puis un lien par skill dans les dossiers de skills réels (~/.agents/skills, et
~/.codex/skills, ~/.claude/skills s'ils sont distincts). Un dossier réel déjà
présent sous ce nom est déplacé dans ~/.local/share/bridget-skills/backup/.
Les chemins du Mac (/Users/moi) sont traduits vers le dossier personnel de la cible.
Aucun envoi si le contenu n'a pas changé depuis le dernier envoi réussi.

Usage : sync-skills.py [--list] [--dry-run] [--force] [--machine M ...] [--quiet]
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import subprocess
import sys
import tarfile
import time
from pathlib import Path

HOME = Path.home()
SOURCE = HOME / ".agents/skills"
SETTINGS = HOME / ".config/bridget/skills-sync.json"
STATE = HOME / ".cache/bridget-skills-sync/state.json"
MASTER_SSH = "cartae"
EXCLUDED = {".git", ".worktrees", ".venv", "venv", "node_modules", "__pycache__", ".pytest_cache",
            ".ruff_cache", ".DS_Store", "dist", "runs", "outputs", "backups", "archives"}
SECRET_NAMES = {"config.local.json", "credentials.json", "auth.json"}
TEXT = {".md", ".py", ".sh", ".bash", ".zsh", ".json", ".toml", ".yaml", ".yml", ".txt", ".html",
        ".js", ".ts", ".css", ".cfg", ".ini"}
MAX_TOTAL_BYTES = 64 * 1024 * 1024
LOCAL_MACHINES = {"monordinateur"}


def log(quiet: bool, *parts: object) -> None:
    if not quiet:
        print(*parts, flush=True)


def is_portable(skill_md: Path) -> bool:
    try:
        lines = skill_md.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError):
        return False
    if not lines or lines[0].strip() != "---":
        return False
    for line in lines[1:80]:
        if line.strip() == "---":
            return False
        if line.split("#", 1)[0].strip().replace(" ", "") == "portable:true":
            return True
    return False


def portable_skills() -> dict[str, Path]:
    found = {}
    for entry in sorted(SOURCE.iterdir()):
        if entry.name.startswith("."):
            continue
        real = entry.resolve()
        if (real / "SKILL.md").is_file() and is_portable(real / "SKILL.md"):
            found[entry.name] = real
    return found


def skill_files(root: Path):
    seen = set()
    for dirpath, dirnames, filenames in os.walk(root, followlinks=True):
        real_dir = os.path.realpath(dirpath)
        if real_dir in seen:
            dirnames[:] = []
            continue
        seen.add(real_dir)
        dirnames[:] = sorted(d for d in dirnames if d not in EXCLUDED and not d.startswith("._"))
        for name in sorted(filenames):
            if name in SECRET_NAMES or name.startswith((".env", "._")) or name.endswith((".pyc", ".pem", ".key")):
                continue
            path = Path(dirpath) / name
            if path.is_file():
                yield path


def translate(data: bytes, suffix: str, target_home: str) -> bytes:
    if target_home == str(HOME) or (suffix and suffix not in TEXT) or b"\0" in data[:4096]:
        return data
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return data
    for old, new in ((f"{HOME}/Nextcloud/10.Scripts", f"{target_home}/10.Scripts"),
                     (f"{HOME}/10.Scripts", f"{target_home}/10.Scripts"),
                     (str(HOME), target_home)):
        text = text.replace(old, new)
    return text.encode("utf-8")


def source_digest(skills: dict[str, Path]) -> str:
    digest = hashlib.sha256()
    for name, root in skills.items():
        for path in skill_files(root):
            digest.update(f"{name}/{path.relative_to(root)}\0".encode())
            digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()[:16]


def build_archive(skills: dict[str, Path], target_home: str) -> bytes:
    buffer = io.BytesIO()
    total = 0
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        for name, root in skills.items():
            for path in skill_files(root):
                data = translate(path.read_bytes(), path.suffix, target_home)
                total += len(data)
                if total > MAX_TOTAL_BYTES:
                    raise SystemExit(f"skills portables trop volumineuses (> {MAX_TOTAL_BYTES} octets) : retirer l'étiquette d'une grosse skill")
                info = tarfile.TarInfo(f"{name}/{path.relative_to(root)}")
                info.size = len(data)
                info.mode = 0o700 if os.access(path, os.X_OK) else 0o600
                info.mtime = int(path.stat().st_mtime)
                tar.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


REMOTE_INSTALL = r'''
import json, os, shutil, sys, time
release, names = sys.argv[1], json.loads(sys.argv[2])
home = os.path.expanduser("~")
base = os.path.join(home, ".local/share/bridget-skills")
releases = os.path.join(base, "releases")
agents = os.path.join(home, ".agents/skills")
if not os.path.lexists(agents):
    os.makedirs(agents, mode=0o700)
dirs = []
for d in (agents, os.path.join(home, ".codex/skills"), os.path.join(home, ".claude/skills")):
    if os.path.isdir(d):
        real = os.path.realpath(d)
        if real not in dirs:
            dirs.append(real)
state_path = os.path.join(base, "installed.json")
try:
    previous = json.load(open(state_path))
except Exception:
    previous = {}
backup = os.path.join(base, "backup", time.strftime("%Y%m%d-%H%M%S"))
moved, linked, removed = [], 0, []
for d in dirs:
    for n in names:
        dst, src = os.path.join(d, n), os.path.join(release, n)
        if os.path.islink(dst):
            os.unlink(dst)
        elif os.path.exists(dst):
            os.makedirs(backup, mode=0o700, exist_ok=True)
            shutil.move(dst, os.path.join(backup, os.path.basename(d) + "-" + n))
            moved.append(dst)
        os.symlink(src, dst)
        linked += 1
    for n in previous.get("names", []):
        dst = os.path.join(d, n)
        if n not in names and os.path.islink(dst) and os.readlink(dst).startswith(releases):
            os.unlink(dst)
            removed.append(n)
keep = {release, previous.get("release")}
for entry in os.listdir(releases):
    path = os.path.join(releases, entry)
    if path not in keep:
        shutil.rmtree(path, ignore_errors=True)
tmp = state_path + ".tmp"
with open(tmp, "w") as f:
    json.dump({"release": release, "names": names, "installed_at": int(time.time())}, f)
os.replace(tmp, state_path)
print(json.dumps({"dirs": dirs, "linked": linked, "moved_to_backup": moved, "removed": sorted(set(removed))}))
'''


def ssh(machine: str, command: str, data: bytes | None = None, timeout: int = 60) -> subprocess.CompletedProcess:
    return subprocess.run(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", machine, command],
                          input=data, capture_output=True, timeout=timeout)


def fleet_machines() -> list[str]:
    res = ssh(MASTER_SSH, "cat ~/.cache/bridget-core/agents.json", timeout=20)
    if res.returncode != 0:
        raise SystemExit(f"registre maître illisible : {res.stderr.decode().strip()}")
    machines = json.loads(res.stdout).get("machines") or {}
    return sorted(m for m, meta in machines.items() if isinstance(meta, dict) and meta.get("enabled", True))


def load_json(path: Path, default):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return default


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--list", action="store_true", help="lister les skills portables et le réglage par machine")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--force", action="store_true", help="envoyer même sans changement")
    parser.add_argument("--machine", action="append", default=[])
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args()

    skills = portable_skills()
    settings = load_json(SETTINGS, {"default": "auto", "machines": {}})
    state = load_json(STATE, {})
    digest = source_digest(skills)
    machines = args.machine or [m for m in fleet_machines() if m not in LOCAL_MACHINES]
    log(args.quiet, f"{len(skills)} skills portables (empreinte {digest}) : {', '.join(skills) or 'aucune'}")
    failures = 0
    for machine in machines:
        home_res = ssh(machine, 'printf %s "$HOME"', timeout=15)
        if home_res.returncode != 0:
            log(args.quiet, f"  {machine} : injoignable, nouvel essai au prochain passage")
            failures += 1
            continue
        target_home = home_res.stdout.decode().strip()
        explicit = settings.get("machines", {}).get(machine)
        mode = explicit or ("off" if os.path.basename(target_home) != HOME.name else settings.get("default", "auto"))
        if args.list:
            log(args.quiet, f"  {machine} ({target_home}) : {mode}{'' if explicit else ' (défaut)'} ; dernier envoi {state.get(machine, {}).get('digest', 'jamais')}")
            continue
        if mode != "auto":
            continue
        if not args.force and state.get(machine, {}).get("digest") == digest:
            continue
        if args.dry_run:
            log(args.quiet, f"  {machine} : enverrait {len(skills)} skills vers {target_home}")
            continue
        archive = build_archive(skills, target_home)
        release = f"{target_home}/.local/share/bridget-skills/releases/{digest}"
        unpack = ssh(machine, f"set -e; umask 077; rm -rf '{release}.tmp'; mkdir -p '{release}.tmp'; "
                     f"tar -xzf - -C '{release}.tmp'; rm -rf '{release}'; mv '{release}.tmp' '{release}'",
                     data=archive, timeout=120)
        if unpack.returncode != 0:
            log(args.quiet, f"  {machine} : copie refusée : {unpack.stderr.decode().strip()[:300]}")
            failures += 1
            continue
        install = ssh(machine, f"python3 - '{release}' '{json.dumps(sorted(skills))}'",
                      data=REMOTE_INSTALL.encode(), timeout=60)
        if install.returncode != 0:
            log(args.quiet, f"  {machine} : installation refusée : {install.stderr.decode().strip()[:300]}")
            failures += 1
            continue
        result = json.loads(install.stdout.decode().strip().splitlines()[-1])
        state[machine] = {"digest": digest, "at": int(time.time()), "skills": len(skills)}
        log(args.quiet, f"  {machine} : {len(skills)} skills installées ; dossiers {result['dirs']} ;"
                        f" mis de côté {len(result['moved_to_backup'])} ; retirées {result['removed']}")
    if not args.list and not args.dry_run:
        STATE.parent.mkdir(parents=True, exist_ok=True)
        tmp = STATE.with_suffix(".tmp")
        tmp.write_text(json.dumps(state, indent=1))
        tmp.replace(STATE)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
