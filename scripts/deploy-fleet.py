#!/usr/bin/env python3
"""Déploiement canari puis flotte complète pour Bridget, piloté par agents.json.

Découvre dynamiquement toutes les machines actives déclarées dans agents.json
(y compris les postes portables comme macbook-m1), active d'abord le canari
(maître + un worker), vérifie l'état réel (processus chargés, droits 0600,
bridget status), puis propage aux autres hôtes joignables.

Règles strictes préservées :
- Ne touche jamais à T3 (service `t3` / `com.bridget.t3` toujours exclu).
- Préserve le registre worker Mac et ne supprime aucun binaire encore ouvert.
- Met à jour `update-host-state.json` atomiquement sous `update-host.lock` en 0600
  après arrêt de l'updater, et ne qualifie `rollback` que si l'image précédente
  couvre tous les formats requis par la nouvelle image (`bridget formats`).
- Signale clairement tout hôte injoignable (ex. MacBook en veille) sans bloquer
  le reste de la flotte. Une machine manquante laisse la livraison incomplète.
- Sur Cartae, sauvegarde et bascule courte protégée par défaut, même en activité.
"""
from __future__ import annotations

import argparse
import hashlib
import inspect
import runpy
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import socket
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
from typing import Any


EXCLUDED_SERVICES = frozenset({
    "t3",
    "t3.service",
    "bridget-t3",
    "bridget-t3.service",
    "com.bridget.t3",
})
EXCLUDED_SERVICE_PREFIXES = ("com.bridget.t3.", "bridget-t3-")
BUILD_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
SERVICE_NAME_RE = re.compile(r"^[A-Za-z0-9._@-]+$")
INSTALL_ROOT_REL = ".local/lib/bridget-communication"
ACTIVE_LINK_REL = ".local/bin/bridget"
CACHE_DIR_REL = ".cache/bridget-core"
MACOS_APP_DIR_REL = "Applications"
MACOS_APP_NAME = "Bridget.app"
MACOS_APP_EXEC_REL = "Applications/Bridget.app/Contents/MacOS/bridget"


def validate_build_name(build_name: str) -> str:
    """Valide strictement --build-name pour empêcher toute injection shell/SQLite ou traversée."""
    if not isinstance(build_name, str) or not BUILD_NAME_RE.fullmatch(build_name) or ".." in build_name:
        raise ValueError(
            f"--build-name invalide {build_name!r} (attendu ^[A-Za-z0-9][A-Za-z0-9._-]{{0,63}}$ sans '..')"
        )
    return build_name


def validate_service_name(service: str) -> str:
    """Valide strictement un nom de service systemd/launchd avant toute commande shell."""
    if not isinstance(service, str) or not SERVICE_NAME_RE.fullmatch(service) or ".." in service:
        raise ValueError(f"nom de service invalide : {service!r}")
    return service


def is_excluded_service(service: str) -> bool:
    """Vrai pour toute variante de service T3 (jamais redémarré automatiquement)."""
    norm = service.strip().lower()
    if norm in EXCLUDED_SERVICES:
        return True
    return any(norm.startswith(prefix) for prefix in EXCLUDED_SERVICE_PREFIXES)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def discover_enabled_machines(agents_data: dict[str, Any]) -> list[str]:
    """Retourne les machine_id actifs déclarés dans agents.json, triés."""
    machines = agents_data.get("machines") or {}
    enabled = [
        machine_id
        for machine_id, meta in machines.items()
        if isinstance(meta, dict) and meta.get("enabled", True) is True
    ]
    return sorted(enabled)


def filter_safe_services(services: list[str]) -> list[str]:
    """Exclut T3 (toutes variantes) et valide chaque nom de service (règle permanente AGENTS.md)."""
    safe: list[str] = []
    for svc in services:
        if is_excluded_service(svc):
            continue
        safe.append(validate_service_name(svc))
    return safe


def rollback_compatible(old_reads: set[str], new_required_reads: set[str]) -> bool:
    """Vrai uniquement si l'ancien binaire sait lire tous les formats requis par le nouveau."""
    if not old_reads or not new_required_reads:
        return False
    return new_required_reads.issubset(old_reads)


def plan_rollout_order(
    machines: list[str],
    master: str,
    canary_worker: str | None = None,
) -> tuple[list[str], list[str]]:
    """Sépare les hôtes en (lot_canari, reste_flotte), worker canari AVANT le maître.

    Activer d'abord un worker isolé permet d'intercepter un binaire défectueux avant
    de toucher au maître central.
    """
    ordered = list(dict.fromkeys(machines))
    canary: list[str] = []
    if canary_worker and canary_worker in ordered and canary_worker != master:
        canary.append(canary_worker)
    else:
        for candidate in ordered:
            if candidate != master:
                canary.append(candidate)
                break
    if master in ordered and master not in canary:
        canary.append(master)
    rest = [m for m in ordered if m not in canary]
    return canary, rest


def detect_local_machine_id() -> str | None:
    update_host = Path.home() / CACHE_DIR_REL / "update-host.json"
    if update_host.is_file():
        try:
            data = json.loads(update_host.read_text(encoding="utf-8"))
            host = data.get("host")
            if isinstance(host, str) and host.strip():
                return host.strip()
        except (OSError, json.JSONDecodeError, ValueError):
            return socket.gethostname().split(".")[0] or None
    return socket.gethostname().split(".")[0] or None


def map_systemd_services(machine_id: str, raw_services: list[str]) -> list[str]:
    mapped: list[str] = []
    for svc in filter_safe_services(raw_services):
        if svc == "core":
            mapped.append("bridget-core.service")
        elif svc == "mobile":
            mapped.append("bridget-mobile.service")
        elif svc == "worker":
            mapped.append(f"bridget-worker-{machine_id}.service")
        elif svc.endswith(".service"):
            mapped.append(svc)
        else:
            mapped.append(f"{svc}.service")
    return list(dict.fromkeys(mapped))


class HostRunner:
    """Exécute des commandes et transferts sur un hôte local ou SSH."""

    def __init__(self, machine_id: str, ssh_alias: str, is_local: bool, timeout: int = 30):
        self.machine_id = machine_id
        self.ssh_alias = ssh_alias
        self.is_local = is_local
        self.timeout = timeout

    def run(self, script: str, timeout: int | None = None) -> subprocess.CompletedProcess[str]:
        effective = timeout or self.timeout
        if self.is_local:
            return subprocess.run(
                ["bash", "-lc", script],
                capture_output=True,
                text=True,
                timeout=effective,
            )
        return subprocess.run(
            [
                "ssh",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=5",
                self.ssh_alias,
                "bash",
                "-s",
            ],
            input=script,
            capture_output=True,
            text=True,
            timeout=effective,
        )

    def copy_binary(self, local_src: Path, remote_dest: str) -> None:
        self.copy_file(local_src, remote_dest, mode=0o700)

    def copy_file(self, local_src: Path, remote_dest: str, mode: int = 0o600) -> None:
        temporary = remote_dest + ".tmp-" + secrets.token_hex(8)
        if self.is_local:
            dest_path = Path(os.path.expanduser(remote_dest))
            dest_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = Path(os.path.expanduser(temporary))
            tmp.write_bytes(local_src.read_bytes())
            os.chmod(tmp, mode)
            os.replace(tmp, dest_path)
            return
        parent = os.path.dirname(remote_dest)
        mkdir = self.run(f"mkdir -p {shlex.quote(parent)}")
        if mkdir.returncode != 0:
            raise RuntimeError(f"mkdir échoué sur {self.machine_id}: {mkdir.stderr.strip()}")
        scp = subprocess.run(
            [
                "scp",
                "-q",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=5",
                str(local_src),
                f"{self.ssh_alias}:{temporary}",
            ],
            capture_output=True,
            text=True,
            timeout=120,
        )
        if scp.returncode != 0:
            raise RuntimeError(f"scp échoué vers {self.machine_id}: {scp.stderr.strip()}")
        oct_mode = format(mode, "o")
        finalize = self.run(
            f"chmod {oct_mode} {shlex.quote(temporary)} && mv -f {shlex.quote(temporary)} {shlex.quote(remote_dest)}"
        )
        if finalize.returncode != 0:
            raise RuntimeError(
                f"finalisation fichier échouée sur {self.machine_id}: {finalize.stderr.strip()}"
            )


def probe_host(runner: HostRunner, is_master: bool = False) -> dict[str, Any]:
    probe_script = f"""
set -e
OS=$(uname -s)
ARCH=$(uname -m)
HOME_DIR="$HOME"
MACHINE_ID={shlex.quote(runner.machine_id)}
IS_MASTER={"1" if is_master else "0"}
ACTIVE=$(readlink "$HOME/.local/bin/bridget" 2>/dev/null || true)
if [ -n "$ACTIVE" ] && [ "${{ACTIVE#/}}" = "$ACTIVE" ]; then
  ACTIVE=$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$HOME/.local/bin/bridget" 2>/dev/null || echo "$ACTIVE")
fi
HOST_CFG=""
if [ -f "$HOME/.cache/bridget-core/update-host.json" ]; then
  HOST_CFG=$(cat "$HOME/.cache/bridget-core/update-host.json")
fi
python3 - "$OS" "$ARCH" "$HOME_DIR" "$ACTIVE" "$HOST_CFG" "$MACHINE_ID" "$IS_MASTER" <<'PY'
import hashlib, json, os, plistlib, subprocess, sys
os_name, arch, home_dir, active, cfg_raw, machine_id, is_master_raw = sys.argv[1:8]
is_master = (is_master_raw == "1")
cfg = {{}}
if cfg_raw.strip():
    try:
        cfg = json.loads(cfg_raw)
    except Exception:
        cfg = {{}}
app_build_name = None
app_source_sha = None
if os_name == "Darwin":
    plist_path = os.path.join(home_dir, "Applications", "Bridget.app", "Contents", "Info.plist")
    if os.path.isfile(plist_path):
        try:
            # Le reçu de construction appartient uniquement à cette application.
            bundle = os.path.join(home_dir, "Applications", "Bridget.app")
            program = os.path.join(bundle, "Contents", "MacOS", "bridget")
            if not active or not os.path.samefile(active, program):
                raise ValueError("Le lien du service désigne un autre programme.")
            subprocess.run(["codesign", "--verify", "--deep", "--strict", bundle],
                           capture_output=True, check=True, timeout=8)
            with open(plist_path, "rb") as pf:
                plist_data = plistlib.load(pf)
            raw_bn = plist_data.get("BridgetBuildName")
            if isinstance(raw_bn, str) and raw_bn.strip():
                app_build_name = raw_bn.strip()
            raw_ss = plist_data.get("BridgetSourceSha256")
            if isinstance(raw_ss, str) and raw_ss.strip():
                app_source_sha = raw_ss.strip()
        except Exception:
            app_build_name = None
            app_source_sha = None
prev_archive = active or None
if os_name == "Darwin" and app_build_name and (not prev_archive or "/bridget-communication/" not in prev_archive):
    cand = os.path.join(home_dir, ".local", "lib", "bridget-communication", app_build_name, "bin", "bridget")
    if os.path.isfile(cand) and os.access(cand, os.X_OK):
        prev_archive = cand
active_sha = None
if active and os.path.isfile(active):
    try:
        h = hashlib.sha256()
        with open(active, "rb") as bf:
            for chunk in iter(lambda: bf.read(1024 * 1024), b""):
                h.update(chunk)
        active_sha = h.hexdigest()
    except Exception:
        active_sha = None
raw_services = [s for s in (cfg.get("services") or []) if isinstance(s, str) and "t3" not in s.lower()]
if not raw_services:
    if os_name == "Linux":
        raw_services = ["core", "worker", "mobile"] if is_master else ["worker"]
    elif os_name == "Darwin":
        raw_services = [f"com.bridget.worker.{{machine_id}}"]
services_active = False
if raw_services:
    if os_name == "Linux":
        mapped = []
        for s in raw_services:
            if s == "core":
                mapped.append("bridget-core.service")
            elif s == "worker":
                mapped.append(f"bridget-worker-{{machine_id}}.service")
            elif s == "mobile":
                mapped.append("bridget-mobile.service")
            else:
                mapped.append(s if s.endswith(".service") else f"{{s}}.service")
        if os.path.isfile(os.path.join(home_dir, ".config/systemd/user/bridget-console.service")):
            mapped.append("bridget-console.service")
        ok_all = True
        for svc in mapped:
            r = subprocess.run(["systemctl", "--user", "is-active", svc], capture_output=True, text=True)
            if r.returncode != 0 or r.stdout.strip() != "active":
                ok_all = False
                break
            pid = subprocess.run(["systemctl", "--user", "show", "-p", "MainPID", "--value", svc],
                                 capture_output=True, text=True).stdout.strip()
            try:
                running = pid.isdigit() and os.path.samefile(f"/proc/{{pid}}/exe", active)
            except OSError:
                running = False
            if not running:
                ok_all = False
                break
        services_active = ok_all
    elif os_name == "Darwin":
        uid = os.getuid()
        ok_all = True
        for svc in raw_services:
            r = subprocess.run(["launchctl", "print", f"gui/{{uid}}/{{svc}}"], capture_output=True, text=True)
            if r.returncode != 0 or "state = running" not in r.stdout:
                ok_all = False
                break
            pid = next((line.split("=", 1)[1].strip() for line in r.stdout.splitlines()
                        if line.strip().startswith("pid = ")), "")
            if not pid.isdigit() or not active_sha:
                ok_all = False
                break
            ls = subprocess.run(["lsof", "-nP", "-a", "-p", pid, "-d", "txt", "-F", "fin"],
                                capture_output=True, text=True)
            identity = "i" + str(os.stat(active).st_ino) + "\\nn" + os.path.realpath(active) + "\\n"
            if ls.returncode or identity not in ls.stdout:
                ok_all = False
                break
        services_active = ok_all
print(json.dumps({{
    "os": os_name,
    "arch": arch,
    "home": home_dir,
    "active_binary": active or None,
    "active_binary_sha256": active_sha,
    "services_active": services_active,
    "app_build_name": app_build_name,
    "app_source_sha256": app_source_sha,
    "previous_archive_binary": prev_archive,
    "update_host": cfg,
}}))
PY
"""
    try:
        res = runner.run(probe_script, timeout=15)
    except subprocess.TimeoutExpired:
        return {"reachable": False, "error": "ssh_timeout"}
    if res.returncode != 0:
        err = (res.stderr or res.stdout or "unreachable").strip().splitlines()
        return {"reachable": False, "error": err[-1] if err else "unreachable"}
    try:
        info = json.loads(res.stdout.strip().splitlines()[-1])
    except Exception as exc:
        return {"reachable": False, "error": f"probe_parse_error:{exc}"}
    info["reachable"] = True
    return info


def check_remote_rollback_compatible(
    runner: HostRunner, old_binary: str | None, new_binary: str
) -> bool:
    if not old_binary or old_binary == new_binary:
        return False
    nonce = secrets.token_hex(16)
    script = f"""
python3 - {shlex.quote(old_binary)} {shlex.quote(new_binary)} {nonce} <<'PY'
import hashlib, json, os, stat, subprocess, sys
old, new, nonce = sys.argv[1:4]

def digest(path):
    meta = os.lstat(path)
    if (not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_mode & 0o022
            or not os.access(path, os.X_OK) or meta.st_size > 512*1024*1024):
        sys.exit(11)
    value = hashlib.sha256()
    with open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(1024*1024), b""):
            value.update(chunk)
    return value.hexdigest()

image, candidate = digest(old), digest(new)
report = subprocess.run([old, "formats", "report", "--nonce", nonce], capture_output=True, timeout=15)
if report.returncode or not 0 < len(report.stdout) <= 8192:
    sys.exit(12)
decision = subprocess.run(
    [new, "formats", "validate-report", "--nonce", nonce, "--sha256", image],
    input=report.stdout, capture_output=True, timeout=10)
if (decision.returncode or json.loads(decision.stdout).get("valid") is not True
        or digest(old) != image or digest(new) != candidate):
    sys.exit(13)
print("compatible")
PY
"""
    res = runner.run(script, timeout=35)
    return res.returncode == 0 and res.stdout.strip() == "compatible"


def read_rollback_pointer(runner: HostRunner, expected: str | None, *, preserve: bool) -> str | None:
    """Ne pas lancer le rangement si le retour conservé ne peut pas être établi."""
    script = """
python3 - <<'PY'
import json, os, stat, sys
from pathlib import Path
home = Path.home()
path = home / ".cache/bridget-core/update-host-state.json"
fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
with os.fdopen(fd, "rb") as stream:
    meta = os.fstat(fd)
    if (not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_nlink != 1
            or stat.S_IMODE(meta.st_mode) != 0o600 or meta.st_size > 1024*1024):
        sys.exit(11)
    value = json.load(stream)["rollback"]
if value is not None:
    target = Path(value)
    meta = target.lstat()
    archive = home / ".local/lib/bridget-communication"
    if (not target.is_absolute() or target.resolve() != target or target.parent.parent.parent != archive
            or target.parts[-2:] != ("bin", "bridget") or not stat.S_ISREG(meta.st_mode)
            or meta.st_uid != os.getuid() or meta.st_mode & 0o022 or not os.access(target, os.X_OK)):
        sys.exit(12)
print(json.dumps(value))
PY
"""
    result = runner.run(script, timeout=10)
    if result.returncode == 0:
        try:
            actual = json.loads(result.stdout)
        except (ValueError, TypeError):
            pass
        else:
            if (actual is None or isinstance(actual, str) and actual) and (preserve or actual == expected):
                return actual
    raise RuntimeError("Retour non confirmé après activation. Conserver les versions et vérifier l’état privé de mise à jour.")


def select_binary_for_host(
    info: dict[str, Any], linux_bin: Path | None, macos_bin: Path | None
) -> Path | None:
    os_name = info.get("os")
    arch = info.get("arch")
    if os_name == "Linux" and arch == "x86_64":
        return linux_bin
    if os_name == "Darwin" and arch == "arm64":
        return macos_bin
    return None


# Le programme de mise à jour est autonome et embarqué dans le binaire.
# Emporter la même garde dans les scripts envoyés aux postes sans dépôt.
_update = runpy.run_path(str(Path(__file__).with_name("update.py")))
RESERVATION_SCRIPT = """
import atexit, contextlib, fcntl, os, platform, stat, sys
from pathlib import Path
class ActivationReserved(Exception):
    pass

""" + inspect.getsource(_update["activation_slot"]) + """
slot = contextlib.ExitStack()
atexit.register(slot.close)

def guard(host, check=None, probe=False):
    try:
        if check is None:
            return activation_slot(slot, Path.home(), host, probe)
        check()
    except ActivationReserved as exc:
        print(f"activation_reserved: {exc}. Attendez la libération de ce poste puis reprenez "
              "la même livraison. Ne retirez aucun marqueur. Les autres travaux peuvent continuer.",
              file=sys.stderr)
        sys.exit(26)
"""


def check_reservations(runner: HostRunner, master: HostRunner) -> None:
    """Contrôle préalable sans création de fichier, y compris en simulation."""
    if runner.machine_id == "berges":
        marker = Path.home() / ".local/share/bridget-ops/mainteneur/berges-reservee"
        try:
            info = marker.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_size > 4096:
                raise ValueError
            expiry = int(marker.read_text().split("|", 1)[0])
        except FileNotFoundError:
            pass
        except (OSError, ValueError):
            raise RuntimeError("activation_reserved: réservation de Berges invérifiable") from None
        else:
            if expiry > time.time():
                raise RuntimeError("activation_reserved: attendre la fin de la réservation de Berges")
    if runner.machine_id == "macbook-m1":
        # Le rôle « exclue » seul concerne les compilations, pas les mises à jour.
        result = master.run("""python3 - <<'PY'
from pathlib import Path
import fnmatch
root = Path.home() / ".cache/bridget-core"
if any(fnmatch.fnmatch(p.name, "m1-*.guard") for p in root.iterdir()):
    raise SystemExit(26)
PY
""", timeout=10)
        if result.returncode:
            raise RuntimeError("activation_reserved: vérifier la levée de la réservation M1 sur le coordinateur")
    script = f"python3 - <<'PY'\n{RESERVATION_SCRIPT}\nguard({runner.machine_id!r}, probe=True)\nPY"
    result = runner.run(script, timeout=10)
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or "Réservation impossible à vérifier sur ce poste.")


def build_activation_script(
    *,
    os_name: str,
    remote_bin: str,
    previous_bin: str | None,
    services: list[str],
    rollback_target: str | None,
    preserve_existing_rollback: bool,
    is_master: bool,
    drain_timeout_secs: int = 10,
    allow_active_restart: bool = False,
    macos_app_tar_remote: str | None = None,
    macos_app_exec: str | None = None,
    build_name: str | None = None,
    expected_bin_sha: str | None = None,
    recovery_sha: str | None = None,
    machine_id: str = "",
) -> str:
    """Construit le script distant atomique d'activation sous flock, avec Gate natif et rollback auto."""
    validated_services = [validate_service_name(svc) for svc in services]
    if any(is_excluded_service(svc) for svc in validated_services):
        raise ValueError("service exclu (T3) detecte dans la liste d'activation")
    payload = {
        "machine_id": machine_id,
        "os_name": os_name,
        "remote_bin": remote_bin,
        "previous_bin": previous_bin,
        "services": validated_services,
        "rollback_target": rollback_target,
        "preserve_existing_rollback": bool(preserve_existing_rollback),
        "is_master": bool(is_master),
        "drain_timeout_secs": max(0, int(drain_timeout_secs)),
        "allow_active_restart": bool(allow_active_restart),
        "macos_app_tar_remote": macos_app_tar_remote,
        "macos_app_exec": macos_app_exec,
        "build_name": build_name,
        "expected_bin_sha": expected_bin_sha,
        "recovery_sha": recovery_sha,
    }
    payload_json = json.dumps(payload, ensure_ascii=False)
    return f"""set -e
python3 - <<'PY'
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import stat
import subprocess
import sys
import tarfile
import time
import uuid

os.umask(0o077)
cfg = json.loads({payload_json!r})
os_name = cfg["os_name"]
remote_bin = cfg["remote_bin"]
previous_bin = cfg["previous_bin"]
services = cfg["services"]
rollback_target = cfg["rollback_target"]
preserve_existing_rollback = cfg["preserve_existing_rollback"]
is_master = cfg["is_master"]
drain_timeout = cfg["drain_timeout_secs"]
allow_active_restart = bool(cfg.get("allow_active_restart"))
macos_app_tar_remote = cfg.get("macos_app_tar_remote")
macos_app_exec = cfg.get("macos_app_exec")
build_name = cfg.get("build_name")
expected_bin_sha = cfg.get("expected_bin_sha")
recovery_sha = cfg.get("recovery_sha")

{RESERVATION_SCRIPT}
host = cfg["machine_id"]
check_slot = guard(host)
home = Path.home()
cache = home / ".cache" / "bridget-core"
cache.mkdir(parents=True, exist_ok=True)
os.chmod(cache, 0o700)
lock_path = cache / "update-host.lock"
state_path = cache / "update-host-state.json"
link_path = home / ".local" / "bin" / "bridget"
link_path.parent.mkdir(parents=True, exist_ok=True)
uid_num = os.getuid()
use_macos_app = bool(os_name == "Darwin" and macos_app_tar_remote and macos_app_exec)
apps_dir = home / "Applications"
app_bundle_path = apps_dir / "Bridget.app"


def run_cmd(cmd, timeout=20):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)


def sha256_path(path_obj):
    h = hashlib.sha256()
    with open(path_obj, "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def intact(name, digest):
    path = Path(name)
    return (path.is_file() and not path.is_symlink() and path.stat().st_uid == uid_num
            and not path.stat().st_mode & 0o022 and os.access(path, os.X_OK)
            and sha256_path(path) == digest)


def qualify_recovery():
    if not recovery_sha:
        return
    if not is_master or os_name != "Linux" or not rollback_target or not expected_bin_sha or recovery_sha == expected_bin_sha:
        raise RuntimeError("Configuration de secours invalide pour ce coordinateur.")
    for name, digest in ((remote_bin, expected_bin_sha), (rollback_target, recovery_sha)):
        if not intact(name, digest):
            raise RuntimeError("Image modifiée avant activation. Vérifier le candidat et son secours.")
    if rollback_target != previous_bin:
        policy = run_cmd([rollback_target, "formats", "policy", "--json"])
        if policy.returncode or json.loads(policy.stdout).get("operator_recovery") is not True:
            raise RuntimeError("Le secours doit refuser tout nouveau mandat.")
    nonce = uuid.uuid4().hex
    report = run_cmd([rollback_target, "formats", "report", "--nonce", nonce])
    if report.returncode:
        raise RuntimeError("Rapport du secours indisponible.")
    decision = subprocess.run(
        [remote_bin, "formats", "validate-report", "--nonce", nonce, "--sha256", recovery_sha],
        input=report.stdout, text=True, capture_output=True, timeout=20,
    )
    if decision.returncode or json.loads(decision.stdout).get("valid") is not True:
        raise RuntimeError("Le secours ne sait pas relire les formats du candidat.")


def unsafe_namespace_entry():
    # Même règle que validate_existing_tree (environment.rs) : le démon refuse de
    # démarrer si un seul élément la viole. Le constater avant toute coupure.
    uid = os.getuid()
    pending = [(cache, 0)]
    while pending:
        path, depth = pending.pop()
        try:
            meta = path.lstat()
            if stat.S_ISLNK(meta.st_mode):
                return path, "lien interdit"
            if meta.st_uid != uid:
                return path, "propriétaire différent"
            if meta.st_mode & 0o077:
                return path, "droits trop ouverts"
            if not stat.S_ISDIR(meta.st_mode):
                if not (stat.S_ISREG(meta.st_mode) or stat.S_ISSOCK(meta.st_mode)):
                    return path, "type interdit"
                continue
            # Profils des fournisseurs : contenu géré par leurs propres programmes.
            if depth == 3 and path.relative_to(cache).parts[0] == "provider-accounts":
                continue
            pending.extend((child, depth + 1) for child in path.iterdir())
        except FileNotFoundError:
            continue
    return None


def refuse_unsafe_namespace():
    found = unsafe_namespace_entry() if is_master else None
    if found:
        print(f"NAMESPACE_NON_PRIVE:{{found[0]}} ({{found[1]}}). Le démon refuserait de redémarrer ; "
              "rien n'a été arrêté ici. Identifier cet élément, le déplacer hors de ce dossier "
              "ou corriger ses droits (0600, dossier 0700), puis reprendre la même version.", file=sys.stderr)
        sys.exit(25)


def starting_missions():
    starting = []
    now_epoch = int(time.time())
    for cmd_file in (home / ".local" / "share" / "bridget-worker").glob("*/store/commands/*.json"):
        try:
            rec = json.loads(cmd_file.read_text(encoding="utf-8"))
        except FileNotFoundError:
            continue
        except (OSError, ValueError):
            print("Reçu de démarrage illisible, vérifier le worker avant de reprendre.", file=sys.stderr)
            sys.exit(25)
        phase = rec.get("phase")
        if phase in ("reserved", "marked", "release_authorized") or (
            phase == "released"
            and not rec.get("native_ready")
            and not rec.get("startup_failed")
            and now_epoch - int(rec.get("created_at") or 0) < 600
        ):
            starting.append(cmd_file.stem[:12])
    return starting


def write_state(data):
    tmp_state = Path(str(state_path) + "." + uuid.uuid4().hex + ".tmp")
    try:
        with tmp_state.open("x", encoding="utf-8") as sf:
            json.dump(data, sf, ensure_ascii=False, separators=(",", ":"))
            sf.flush()
            os.fsync(sf.fileno())
        os.chmod(tmp_state, 0o600)
        os.replace(tmp_state, state_path)
    finally:
        tmp_state.unlink(missing_ok=True)


def switch_symlink(target):
    tmp_link = link_path.with_name(f".bridget.next.{{uuid.uuid4().hex}}")
    try:
        os.symlink(target, tmp_link)
        os.replace(tmp_link, link_path)
    finally:
        if tmp_link.is_symlink():
            tmp_link.unlink(missing_ok=True)


def linux_services_with_optional_console():
    svcs = list(services)
    console_unit = home / ".config" / "systemd" / "user" / "bridget-console.service"
    if console_unit.is_file() and "bridget-console.service" not in svcs:
        svcs.append("bridget-console.service")
    return svcs


def restart_services():
    if os_name == "Linux":
        svcs = linux_services_with_optional_console()
        # Un worker installé à la main (ex. ines) peut ne pas avoir d'updater.
        if (home / ".config" / "systemd" / "user" / "bridget-updates.service").is_file():
            svcs.append("bridget-updates.service")
        cmd = ["systemctl", "--user", "restart", *svcs]
        res = run_cmd(cmd, timeout=45)
        if res.returncode != 0:
            raise RuntimeError(f"systemctl restart echoue: {{(res.stderr or res.stdout).strip()}}")
    else:
        for svc in services:
            res = run_cmd(["launchctl", "kickstart", "-k", f"gui/{{uid_num}}/{{svc}}"], timeout=20)
            if res.returncode != 0:
                raise RuntimeError(f"launchctl kickstart echoue ({{svc}}): {{(res.stderr or res.stdout).strip()}}")
        updates_plist = home / "Library" / "LaunchAgents" / "com.bridget.updates.plist"
        if updates_plist.is_file():
            run_cmd(["launchctl", "bootstrap", f"gui/{{uid_num}}", str(updates_plist)], timeout=15)
        console_plist = home / "Library" / "LaunchAgents" / "com.bridget.console.plist"
        if console_plist.is_file():
            res_c = run_cmd(["launchctl", "kickstart", "-k", f"gui/{{uid_num}}/com.bridget.console"], timeout=15)
            if res_c.returncode != 0:
                run_cmd(["launchctl", "bootstrap", f"gui/{{uid_num}}", str(console_plist)], timeout=15)


def verify_services(expected_bin):
    verified = []
    if os_name == "Linux":
        for svc in linux_services_with_optional_console():
            state = ""
            pid = ""
            exe = "?"
            for _ in range(15):
                state = run_cmd(["systemctl", "--user", "is-active", svc], timeout=5).stdout.strip()
                pid = run_cmd(["systemctl", "--user", "show", "-p", "MainPID", "--value", svc], timeout=5).stdout.strip()
                if pid.isdigit():
                    try:
                        exe = os.path.realpath(f"/proc/{{pid}}/exe")
                    except OSError:
                        exe = "?"
                else:
                    exe = "?"
                if state == "active" and exe == expected_bin:
                    break
                time.sleep(1)
            if state != "active":
                raise RuntimeError(f"SERVICE_NOT_ACTIVE:{{svc}}:{{state}}")
            if exe != expected_bin:
                raise RuntimeError(f"EXE_MISMATCH:{{svc}}:{{exe}}")
            verified.append(f"{{svc}}:{{state}}:{{pid}}:{{exe}}")
    else:
        if use_macos_app:
            cs = run_cmd(["codesign", "--verify", "--deep", "--strict", str(app_bundle_path)], timeout=15)
            if cs.returncode != 0:
                raise RuntimeError(f"APP_CODESIGN_INVALID:{{(cs.stderr or cs.stdout).strip()}}")
            if build_name:
                with open(app_bundle_path / "Contents" / "Info.plist", "rb") as pf:
                    plist_data = plistlib.load(pf)
                actual_bn = plist_data.get("BridgetBuildName")
                if actual_bn != build_name:
                    raise RuntimeError(f"APP_BUILD_MISMATCH:{{actual_bn}}!={{build_name}}")
            if expected_bin_sha:
                actual_sha = sha256_path(expected_bin)
                if actual_sha != expected_bin_sha:
                    raise RuntimeError(f"APP_SHA_MISMATCH:{{actual_sha}}!={{expected_bin_sha}}")
        time.sleep(2)
        for svc in services:
            pid = ""
            exe_ok = False
            for _ in range(8):
                lst = run_cmd(["launchctl", "list"], timeout=5)
                pid = ""
                for line in lst.stdout.splitlines():
                    parts = line.split()
                    if len(parts) >= 3 and parts[2] == svc:
                        pid = parts[0]
                        break
                if pid and pid != "-" and pid.isdigit():
                    ls = run_cmd(["lsof", "-n", "-P", "-a", "-p", pid, "-d", "txt", "-F", "n"], timeout=5)
                    if expected_bin in ls.stdout:
                        exe_ok = True
                        break
                time.sleep(1)
            if not pid or pid == "-":
                raise RuntimeError(f"SERVICE_NOT_RUNNING:{{svc}}")
            if not exe_ok:
                raise RuntimeError(f"EXE_MISMATCH:{{svc}}:{{pid}}")
            verified.append(f"{{svc}}:active:{{pid}}:{{expected_bin}}")
    if is_master:
        # Le bail interdit les appels métier, y compris status. Utiliser le
        # contrôle administratif jusqu'à sa libération, puis le test de fumée.
        st_res = run_cmd([str(link_path), "updates", "status"], timeout=20)
        if st_res.returncode != 0:
            raise RuntimeError(f"MASTER_STATUS_FAILED:{{(st_res.stderr or st_res.stdout).strip()}}")
    return verified


# Restaurer uniquement la surveillance qui était active en cas de refus.
import atexit
switched = False
watcher_stop_requested = False
if os_name == "Linux":
    watcher_running = run_cmd(["systemctl", "--user", "is-active", "bridget-updates.service"]).returncode == 0
else:
    watcher_running = run_cmd(["launchctl", "print", f"gui/{{uid_num}}/com.bridget.updates"]).returncode == 0


@atexit.register
def restore_watcher():
    if switched or not watcher_running or not watcher_stop_requested:
        return
    if os_name == "Linux":
        cmd = ["systemctl", "--user", "start", "bridget-updates.service"]
    else:
        cmd = ["launchctl", "bootstrap", f"gui/{{uid_num}}", str(home / "Library/LaunchAgents/com.bridget.updates.plist")]
    if run_cmd(cmd, timeout=15).returncode:
        print("UPDATER_RESTORE_FAILED", file=sys.stderr)


# 1. Arreter l'updater local avant de prendre le verrou exclusif.
guard(host, check_slot)
watcher_stop_requested = True
if os_name == "Linux":
    run_cmd(["systemctl", "--user", "stop", "bridget-updates.service"], timeout=15)
else:
    run_cmd(["launchctl", "bootout", f"gui/{{uid_num}}/com.bridget.updates"], timeout=15)
    time.sleep(1)

# 2. Acquérir update-host.lock AVANT toute bascule du lien symbolique.
lock_fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
with os.fdopen(lock_fd, "r+") as lf, contextlib.ExitStack() as cleanup:
    lock_deadline = time.monotonic() + 5.0
    while True:
        try:
            fcntl.flock(lf.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            if time.monotonic() >= lock_deadline:
                print("LOCK_BUSY:update-host.lock", file=sys.stderr)
                sys.exit(24)
            time.sleep(0.1)

    guard(host, check_slot)
    qualify_recovery()
    refuse_unsafe_namespace()
    # 3. Drainage borne via le Gate natif (`bridget updates prepare <token>`) si disponible.
    gate_token = str(uuid.uuid4())
    gate_acquired = False
    gate_reason = "unavailable"

    @cleanup.callback
    def release_gate():
        if gate_acquired and link_path.exists():
            released = run_cmd([str(link_path), "updates", "finish", gate_token], timeout=8)
            if released.returncode:
                raise RuntimeError("Libération du bail à vérifier avec bridget updates status.")

    if is_master and link_path.exists():
        drain_deadline = time.monotonic() + drain_timeout
        while True:
            prep = run_cmd([str(link_path), "updates", "prepare", gate_token], timeout=8)
            raw = (prep.stdout or prep.stderr or "").strip()
            try:
                parsed = json.loads(raw) if raw else {{}}
            except ValueError:
                parsed = {{}}
            if prep.returncode == 0 and parsed.get("status") == "ok":
                gate_acquired = True
                gate_reason = "prepared"
                break
            code = str(parsed.get("code") or "unavailable")
            gate_reason = code
            if code in ("update_operations_active", "update_missions_active_or_unconfirmed") and time.monotonic() < drain_deadline:
                time.sleep(1)
                continue
            break
        print(f"GATE:{{gate_reason}}")
    if is_master and not gate_acquired:
        # Une mission déjà lancée peut survivre au changement de service.
        # Une opération atomique en cours ou un état inconnu reste bloquant.
        if allow_active_restart and gate_reason == "update_missions_active_or_unconfirmed":
            def require_restart_condition(ok, detail):
                if not ok:
                    print(f"Bascule courte impossible ({{detail}}). Vérifiez la protection des missions avant de reprendre.", file=sys.stderr)
                    sys.exit(25)

            require_restart_condition(os_name == "Linux" and "bridget-core.service" in services, "service central absent")
            require_restart_condition(rollback_target and os.access(rollback_target, os.X_OK), "retour compatible absent")
            # Le refus pour missions précède le contrôle de l'activation concurrente.
            try:
                lease = json.loads((cache / "update-activation.json").read_text())
                uuid.UUID(lease["token"])
                require_restart_condition(int(lease["expires_at"]) <= time.time(), "autre activation en cours")
            except FileNotFoundError:
                pass
            except (OSError, KeyError, ValueError, TypeError, AttributeError):
                require_restart_condition(False, "état de l'activation illisible")
            socket = run_cmd(["systemctl", "--user", "is-active", "bridget-core.socket"])
            require_restart_condition(socket.returncode == 0 and socket.stdout.strip() == "active", "bridget-core.socket inactif")
            for svc in services:
                if svc == "bridget-core.service" or svc.startswith("bridget-worker"):
                    check = run_cmd(["systemctl", "--user", "show", svc, "-p", "KillMode", "-p", "SendSIGKILL"])
                    protected = {{"KillMode=process", "SendSIGKILL=no"}}.issubset(check.stdout.splitlines())
                    require_restart_condition(check.returncode == 0 and protected, svc)
        else:
            print(f"Activation différée sur cet hôte ({{gate_reason}}). Vérifiez bridget updates status et les missions avant de reprendre.", file=sys.stderr)
            sys.exit(25)

    # 3b. Ne jamais redémarrer un worker pendant le démarrage d'une mission : le canal
    # d'état du lanceur appartient au worker qui l'a créé. Un redémarrage à ce moment
    # laisse la mission orpheline jusqu'à sa fin (incident Sentinelles 3D du 10/12/2026).
    start_wait_deadline = time.monotonic() + 120
    start_wait_reason = "none"
    while True:
        starting = starting_missions()
        if not starting and is_master and not gate_acquired:
            # La préparation précède la création du reçu de commande.
            # Réserver la bascule côté coordinateur avant le dernier contrôle.
            # Une réponse en cours se termine en 60 s au plus côté maître.
            reserve_deadline = time.monotonic() + (max(drain_timeout, 65) if drain_timeout else 0)
            while True:
                reservation = run_cmd([str(link_path), "updates", "prepare-protected", gate_token], timeout=8)
                try:
                    reply = json.loads((reservation.stdout or reservation.stderr).strip())
                except ValueError:
                    reply = None
                if not isinstance(reply, dict):
                    reply = {{}}
                if reservation.returncode == 0 and reply.get("status") == "ok":
                    gate_acquired = True
                    require_restart_condition(
                        type(reply.get("expires_at")) is int and reply["expires_at"] > time.time() + 60,
                        "durée restante du bail insuffisante",
                    )
                    break
                if reply.get("code") == "update_operations_active" and time.monotonic() < reserve_deadline:
                    time.sleep(1)
                    continue
                refusal = reply.get("code") if isinstance(reply.get("code"), str) else "sans réponse lisible"
                require_restart_condition(False, f"réservation non confirmée, réponse du maître : {{refusal}}. update_operations_active = une préparation, un lancement ou une réponse est encore en cours")
            print(f"GATE:protected_active_restart({{gate_reason}})")
            # Recontrôler sous le bail. Ne pas retenir le service si une
            # commande est apparue pendant la réservation.
            continue
        if not starting:
            break
        if gate_acquired or time.monotonic() >= start_wait_deadline:
            print("Démarrage de mission non confirmé. Attendre la confirmation du lancement avant de reprendre sur cette machine.", file=sys.stderr)
            sys.exit(25)
        start_wait_reason = "waited"
        time.sleep(2)
    print(f"START_WAIT:{{start_wait_reason}}")

    switched = False
    swapped_app = False
    prev_app_backup = None
    stage_dir = None
    state_backed_up = state_written = False
    bak_path = Path(str(state_path) + ".bak")
    try:
        if use_macos_app:
            apps_dir.mkdir(parents=True, exist_ok=True)
            stage_dir = apps_dir / f".Bridget.stage.{{uuid.uuid4().hex}}"
            stage_dir.mkdir(mode=0o755, parents=True, exist_ok=True)
            with tarfile.open(macos_app_tar_remote, "r:gz") as tf:
                for member in tf.getmembers():
                    if member.name.startswith("/") or ".." in Path(member.name).parts:
                        raise RuntimeError(f"TAR_UNSAFE_PATH:{{member.name}}")
                tf.extractall(stage_dir)
            staged_app = stage_dir / "Bridget.app"
            if not (staged_app / "Contents" / "MacOS" / "bridget").is_file():
                raise RuntimeError("STAGED_APP_MISSING_BINARY")
            cs_pre = run_cmd(["codesign", "--verify", "--deep", "--strict", str(staged_app)], timeout=15)
            if cs_pre.returncode != 0:
                raise RuntimeError(f"STAGED_APP_CODESIGN_INVALID:{{(cs_pre.stderr or cs_pre.stdout).strip()}}")
        # Une mission a pu arriver pendant cette préparation (inc-20261223-dc63368e).
        # Le coordinateur, lui, tient déjà le bail : aucun lancement n'y est admis.
        last_check_deadline = time.monotonic() + 60
        while not gate_acquired and starting_missions():
            if time.monotonic() >= last_check_deadline:
                print("Démarrage de mission non confirmé. Attendre la confirmation du lancement avant de reprendre sur cette machine.", file=sys.stderr)
                sys.exit(25)
            time.sleep(1)
        guard(host, check_slot)
        data = {{}}
        if state_path.exists():
            data = json.loads(state_path.read_text(encoding="utf-8"))
            shutil.copy2(state_path, bak_path)
            os.chmod(bak_path, 0o600)
            state_backed_up = True
        if not preserve_existing_rollback:
            data["rollback"] = rollback_target
        write_state(data)
        state_written = True

        if use_macos_app:
            if app_bundle_path.exists() or app_bundle_path.is_symlink():
                prev_app_backup = apps_dir / f".Bridget.app.prev.{{uuid.uuid4().hex}}"
                os.rename(app_bundle_path, prev_app_backup)
            os.rename(staged_app, app_bundle_path)
            swapped_app = True
            switch_symlink(macos_app_exec)
            active_expected_bin = macos_app_exec
        else:
            switch_symlink(remote_bin)
            active_expected_bin = remote_bin
        switched = True
        restart_services()
        verified = verify_services(active_expected_bin)
        if json.loads(state_path.read_text(encoding="utf-8")).get("rollback") != data.get("rollback"):
            raise RuntimeError("La version de retour a changé pendant la bascule.")
        mode = os.stat(state_path).st_mode & 0o777
        if mode != 0o600:
            raise RuntimeError(f"BAD_PERMS:{{oct(mode)}}")
        if prev_app_backup and prev_app_backup.exists():
            shutil.rmtree(prev_app_backup, ignore_errors=True)
        for line in verified:
            print(f"VERIFY:{{line}}")
    except Exception as exc:
        print(f"ACTIVATION_ERROR:{{exc}}", file=sys.stderr)
        if swapped_app:
            try:
                if app_bundle_path.exists():
                    failed_app = apps_dir / f".Bridget.app.failed.{{uuid.uuid4().hex}}"
                    os.rename(app_bundle_path, failed_app)
                    shutil.rmtree(failed_app, ignore_errors=True)
                if prev_app_backup and prev_app_backup.exists():
                    os.rename(prev_app_backup, app_bundle_path)
            except Exception as app_rb_exc:
                print(f"APP_ROLLBACK_FAILED:{{app_rb_exc}}", file=sys.stderr)
        # Le coordinateur peut avoir enregistré un nouveau format. Ne jamais
        # remettre le lecteur précédent s'il a échoué à la qualification.
        fallback = rollback_target if is_master else previous_bin
        if not switched and state_written:
            if state_backed_up:
                write_state(json.loads(bak_path.read_text(encoding="utf-8")))
            else:
                state_path.unlink(missing_ok=True)
        elif switched and fallback and os.access(fallback, os.X_OK):
            try:
                # Ne pas demander une seconde attestation au candidat en échec.
                if recovery_sha and not intact(fallback, recovery_sha):
                    raise RuntimeError("Image de secours modifiée pendant l'activation.")
                if is_master:
                    data["rollback"] = None
                    write_state(data)
                elif state_backed_up:
                    write_state(json.loads(bak_path.read_text(encoding="utf-8")))
                switch_symlink(fallback)
                restart_services()
                if is_master:
                    verify_services(fallback)
                print(f"ROLLBACK_PERFORMED:{{fallback}}", file=sys.stderr)
            except Exception as rb_exc:
                print(f"ROLLBACK_FAILED:{{rb_exc}}", file=sys.stderr)
        elif switched and is_master:
            print("Vérifiez le service actif de ce coordinateur et fournissez une image de secours compatible avant de reprendre. Aucun retour qualifié disponible. Aucun retour automatique tenté. Conservez la sauvegarde et les reçus.", file=sys.stderr)
        sys.exit(21)
    finally:
        if stage_dir and stage_dir.exists():
            shutil.rmtree(stage_dir, ignore_errors=True)
        if macos_app_tar_remote:
            try:
                Path(macos_app_tar_remote).unlink(missing_ok=True)
            except OSError:
                pass
PY
"""


def prepare_macos_app_bundle_tar(
    macos_bin: Path,
    build_name: str,
    work_dir: Path,
) -> tuple[Path, Path, str]:
    """Construit, signe et emballe Bridget.app localement pour distribution sur tous les Mac."""
    import importlib.util as _ilu_cs

    sign_script = Path(__file__).resolve().parent / "macos_codesign.py"
    spec = _ilu_cs.spec_from_file_location("bridget_macos_codesign", sign_script)
    assert spec and spec.loader
    cs_mod = _ilu_cs.module_from_spec(spec)
    spec.loader.exec_module(cs_mod)

    staged_app = work_dir / MACOS_APP_NAME
    source_sha = sha256_file(macos_bin)
    cs_mod.build_and_sign_macos_app_bundle(
        macos_bin,
        staged_app,
        build_name=build_name,
        source_sha256=source_sha,
        require_stable_identity=True,
    )
    signed_exec = staged_app / "Contents" / "MacOS" / "bridget"
    signed_sha = sha256_file(signed_exec)
    tar_path = work_dir / f"bridget-app-{build_name}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tf:
        tf.add(staged_app, arcname=MACOS_APP_NAME)
    return tar_path, signed_exec, signed_sha


def deploy_one_host(
    runner: HostRunner,
    info: dict[str, Any],
    src_binary: Path,
    expected_sha: str,
    build_name: str,
    is_master: bool,
    backup_db: bool,
    rollback_policy: str,
    dry_run: bool,
    keep_db_backups: int | None = 3,
    drain_timeout_secs: int = 10,
    allow_active_restart: bool = False,
    macos_app_tar: Path | None = None,
    recovery_bin: Path | None = None,
    *,
    coordinator: HostRunner,
) -> dict[str, Any]:
    build_name = validate_build_name(build_name)
    home_dir = info["home"]
    os_name = info["os"]
    remote_bin = f"{home_dir}/{INSTALL_ROOT_REL}/{build_name}/bin/bridget"
    previous_bin = info.get("active_binary")
    previous_archive_bin = info.get("previous_archive_binary") or previous_bin
    raw_services = list((info.get("update_host") or {}).get("services") or [])
    if os_name == "Linux":
        if not raw_services:
            raw_services = ["core", "worker", "mobile"] if is_master else ["worker"]
        services = map_systemd_services(runner.machine_id, raw_services)
    else:
        if not raw_services:
            raw_services = [f"com.bridget.worker.{runner.machine_id}"]
        services = filter_safe_services(raw_services)

    plan = {
        "machine_id": runner.machine_id,
        "os": os_name,
        "arch": info.get("arch"),
        "target_binary": remote_bin,
        "previous_binary": previous_bin,
        "services": services,
        "backup_db": bool(is_master and backup_db),
    }
    if os_name == "Darwin" and macos_app_tar is not None:
        plan["macos_app_bundle"] = f"{home_dir}/{MACOS_APP_DIR_REL}/{MACOS_APP_NAME}"
    check_reservations(runner, coordinator)
    if dry_run:
        plan["status"] = "dry_run"
        return plan

    # 1. Sauvegarde SQLite en umask 077 via API Python sqlite3.backup (zero injection) + compression.
    if is_master and allow_active_restart and not backup_db:
        raise ValueError("La bascule courte nécessite une sauvegarde de la base.")
    if is_master and backup_db:
        db_src = f"{home_dir}/{CACHE_DIR_REL}/bridget.db"
        bak = f"{home_dir}/{CACHE_DIR_REL}/bridget.db.before-{build_name}.bak"
        bak_script = f"""set -e
umask 077
python3 - <<'PY'
import os, sqlite3
os.umask(0o077)
src_path = {db_src!r}
dst_path = {bak!r}
if not os.path.isfile(src_path) or not os.path.getsize(src_path):
    raise RuntimeError("Base de production absente ou vide")
if os.path.exists(dst_path):
    os.unlink(dst_path)
with sqlite3.connect("file:" + src_path + "?mode=ro", uri=True) as src_conn, sqlite3.connect(dst_path) as dst_conn:
    src_conn.backup(dst_conn)
os.chmod(dst_path, 0o600)
PY
if command -v zstd >/dev/null 2>&1; then
  zstd -q -T0 -3 --rm -f {shlex.quote(bak)}
  chmod 600 {shlex.quote(bak + '.zst')}
  echo {shlex.quote(bak + '.zst')}
elif command -v gzip >/dev/null 2>&1; then
  gzip -1 -f {shlex.quote(bak)}
  chmod 600 {shlex.quote(bak + '.gz')}
  echo {shlex.quote(bak + '.gz')}
else
  echo {shlex.quote(bak)}
fi
"""
        bak_res = runner.run(bak_script, timeout=90)
        if bak_res.returncode != 0:
            raise RuntimeError(f"sauvegarde bridget.db échouée: {bak_res.stderr.strip()}")
        plan["db_backup"] = bak_res.stdout.strip().splitlines()[-1] if bak_res.stdout.strip() else bak
        if keep_db_backups is not None and keep_db_backups > 0:
            rot_script = f"""
python3 - <<'PY'
import json
from pathlib import Path
cache_dir = Path({(home_dir + '/' + CACHE_DIR_REL)!r})
keep = {int(keep_db_backups)}
cfg_file = cache_dir / "disk-maintenance.json"
if cfg_file.is_file():
    try:
        cfg_keep = int(json.loads(cfg_file.read_text()).get("keep_db_backups", keep))
        if 1 <= cfg_keep <= 10:
            keep = cfg_keep
    except (OSError, json.JSONDecodeError, ValueError):
        pass
cands = sorted(
    (
        p for p in cache_dir.iterdir()
        if p.is_file() and not p.is_symlink()
        and p.name.startswith("bridget.db.before-")
        and (p.name.endswith(".bak") or p.name.endswith(".bak.zst") or p.name.endswith(".bak.gz"))
    ),
    key=lambda p: (p.stat().st_mtime, p.name),
    reverse=True,
)
removed, freed = [], 0
for p in cands[keep:]:
    freed += p.stat().st_size
    p.unlink(missing_ok=True)
    removed.append(p.name)
print(json.dumps({{"removed": removed, "kept": [p.name for p in cands[:keep]], "freed_bytes": freed}}))
PY
"""
            rot_res = runner.run(rot_script, timeout=30)
            if rot_res.returncode == 0 and rot_res.stdout.strip():
                try:
                    plan["db_backup_rotation"] = json.loads(rot_res.stdout.strip())
                except (json.JSONDecodeError, ValueError):
                    plan["db_backup_rotation"] = None

    # 2. Copie du binaire et vérification SHA-256.
    runner.copy_binary(src_binary, remote_bin)
    sha_cmd = (
        f"sha256sum {shlex.quote(remote_bin)} | awk '{{print $1}}'"
        if os_name == "Linux"
        else f"shasum -a 256 {shlex.quote(remote_bin)} | awk '{{print $1}}'"
    )
    sha_res = runner.run(sha_cmd, timeout=20)
    actual_sha = (sha_res.stdout or "").strip()
    if sha_res.returncode != 0 or actual_sha != expected_sha:
        raise RuntimeError(
            f"empreinte SHA-256 invalide sur {runner.machine_id}: {actual_sha!r} != {expected_sha!r}"
        )

    # 3. Qualification du rollback (jamais de faux rollback incompatible).
    preserve_existing_rollback = bool(previous_archive_bin and previous_archive_bin == remote_bin)
    if rollback_policy == "null":
        rollback_target = None
        preserve_existing_rollback = False
    elif preserve_existing_rollback:
        rollback_target = None
    else:
        rollback_target = (
            previous_archive_bin
            if check_remote_rollback_compatible(runner, previous_archive_bin, remote_bin)
            else None
        )
    recovery_sha = None
    if is_master and os_name == "Linux" and rollback_target:
        recovery_sha = info.get("active_binary_sha256")
        if not recovery_sha or previous_bin != rollback_target:
            raise RuntimeError("Vérifier l’image active du coordinateur avant de reprendre la livraison.")
    if is_master and os_name == "Linux" and recovery_bin and not rollback_target and not preserve_existing_rollback:
        if rollback_policy != "auto":
            raise ValueError("Le secours exige le contrôle automatique de compatibilité.")
        recovery_sha = sha256_file(recovery_bin)
        if recovery_sha == expected_sha:
            raise ValueError("Le secours doit être différent du candidat.")
        rollback_target = f"{home_dir}/{INSTALL_ROOT_REL}/secours-{recovery_sha[:32]}/bin/bridget"
        if rollback_target in (previous_bin, previous_archive_bin, remote_bin):
            raise ValueError("Le secours ne doit pas remplacer une image en service.")
        runner.copy_binary(recovery_bin, rollback_target)
    plan["rollback"] = "preserved" if preserve_existing_rollback else rollback_target

    # 3b. Transfert du bundle signe Bridget.app sur macOS pour stabiliser les permissions TCC.
    macos_app_tar_remote = None
    macos_app_exec = None
    if os_name == "Darwin" and macos_app_tar is not None:
        macos_app_tar_remote = f"{home_dir}/{CACHE_DIR_REL}/.bridget-app-{build_name}.tar.gz"
        macos_app_exec = f"{home_dir}/{MACOS_APP_EXEC_REL}"
        runner.copy_file(macos_app_tar, macos_app_tar_remote, mode=0o600)

    # 4. Activation atomique sous flock + Gate natif + redémarrage + vérification + rollback auto.
    if runner.machine_id in ("berges", "macbook-m1"):
        check_reservations(runner, coordinator)
    activate_script = build_activation_script(
        machine_id=runner.machine_id,
        os_name=os_name,
        remote_bin=remote_bin,
        previous_bin=previous_bin,
        services=services,
        rollback_target=rollback_target,
        preserve_existing_rollback=preserve_existing_rollback,
        is_master=is_master,
        drain_timeout_secs=drain_timeout_secs,
        allow_active_restart=allow_active_restart,
        macos_app_tar_remote=macos_app_tar_remote,
        macos_app_exec=macos_app_exec,
        build_name=build_name,
        expected_bin_sha=expected_sha,
        recovery_sha=recovery_sha,
    )
    act_res = runner.run(activate_script, timeout=240 + max(drain_timeout_secs, 0))
    if act_res.returncode != 0:
        rb_lines = [
            line.split(":", 1)[1]
            for line in (act_res.stdout + "\n" + act_res.stderr).splitlines()
            if line.startswith("ROLLBACK_PERFORMED:")
        ]
        rb_note = f" [rollback auto effectué vers {rb_lines[-1]}]" if rb_lines else ""
        raise RuntimeError(
            f"activation échouée sur {runner.machine_id}{rb_note}: {(act_res.stderr or act_res.stdout).strip()}"
        )
    plan["verified_services"] = [
        line.split(":", 1)[1]
        for line in act_res.stdout.splitlines()
        if line.startswith("VERIFY:")
    ]
    gate_lines = [
        line.split(":", 1)[1]
        for line in act_res.stdout.splitlines()
        if line.startswith("GATE:")
    ]
    if gate_lines:
        plan["gate_status"] = gate_lines[-1]
    if is_master:
        plan["master_status_ok"] = True

    # 6. Nettoyage conservateur des anciens binaires inutilisés (garde actif + précédent + rollback + ouverts).
    keep_names = {build_name}
    for kept_path in (previous_bin, previous_archive_bin, rollback_target):
        if kept_path:
            parts = Path(kept_path).parts
            if "bridget-communication" in parts:
                idx = parts.index("bridget-communication")
                if idx + 1 < len(parts):
                    keep_names.add(parts[idx + 1])
    persisted_rb = read_rollback_pointer(runner, rollback_target, preserve=preserve_existing_rollback)
    plan["observed_rollback"] = persisted_rb
    if persisted_rb:
        parts = Path(persisted_rb).parts
        if "bridget-communication" in parts:
            idx = parts.index("bridget-communication")
            if idx + 1 < len(parts):
                keep_names.add(parts[idx + 1])
    keep_literal = " ".join(shlex.quote(k) for k in sorted(keep_names))
    if os_name == "Linux":
        clean_script = f"""
for d in "$HOME/{INSTALL_ROOT_REL}"/*; do
  [ -d "$d" ] || continue
  name=$(basename "$d")
  skip=0
  for k in {keep_literal}; do [ "$name" = "$k" ] && skip=1; done
  [ "$skip" -eq 1 ] && continue
  in_use=0
  for exe in /proc/[0-9]*/exe; do
    t=$(readlink -f "$exe" 2>/dev/null || true)
    case "$t" in "$d"/*) in_use=1;; esac
  done
  if [ "$in_use" -eq 0 ]; then
    rm -rf "$d"
    echo "REMOVED:$name"
  else
    echo "KEPT_IN_USE:$name"
  fi
done
"""
    else:
        clean_script = f"""
if ! command -v lsof >/dev/null 2>&1; then
  echo "SKIP_NO_LSOF"
  exit 0
fi
for d in "$HOME/{INSTALL_ROOT_REL}"/*; do
  [ -d "$d" ] || continue
  name=$(basename "$d")
  skip=0
  for k in {keep_literal}; do [ "$name" = "$k" ] && skip=1; done
  [ "$skip" -eq 1 ] && continue
  err_file=$(mktemp)
  out=$(lsof -n -P +D "$d" 2>"$err_file")
  rc=$?
  err_txt=$(cat "$err_file" 2>/dev/null || true)
  rm -f "$err_file"
  if [ "$rc" -eq 0 ] || [ -n "$out" ]; then
    echo "KEPT_IN_USE:$name"
  elif [ "$rc" -gt 1 ] || [ -n "$err_txt" ]; then
    echo "KEPT_LSOF_ERROR:$name"
  else
    rm -rf "$d"
    echo "REMOVED:$name"
  fi
done
"""
    clean_res = runner.run(clean_script, timeout=30)
    plan["removed_builds"] = [
        line.split(":", 1)[1]
        for line in clean_res.stdout.splitlines()
        if line.startswith("REMOVED:")
    ]
    plan["status"] = "activated"
    return plan


def load_agents_json(agents_json: Path | None, master: str, master_ssh: str) -> dict[str, Any]:
    if agents_json is not None:
        return json.loads(agents_json.read_text(encoding="utf-8"))
    res = subprocess.run(
        [
            "ssh",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=5",
            master_ssh,
            "cat ~/.cache/bridget-core/agents.json",
        ],
        capture_output=True,
        text=True,
        timeout=15,
    )
    if res.returncode != 0:
        raise RuntimeError(
            f"impossible de lire agents.json depuis {master} ({master_ssh}): {res.stderr.strip()}"
        )
    return json.loads(res.stdout)


def parse_ssh_map(entries: list[str]) -> dict[str, str]:
    mapping: dict[str, str] = {}
    for item in entries:
        if "=" not in item:
            raise ValueError(f"--ssh-map invalide (attendu machine_id=alias): {item}")
        k, v = item.split("=", 1)
        mapping[k.strip()] = v.strip()
    return mapping


# Un relais entre machines garde son programme en mémoire : sans relance, un
# correctif du relais reste sans effet (berges, 24/12/2026 : trois jours de retard).
# Relancer seulement ceux partis avant l'installation, puis relire leur âge.
RELAY_RELOAD_SCRIPT = """python3 - <<'PY'
""" + RESERVATION_SCRIPT + r"""
import os, re, subprocess, time
from pathlib import Path

def run(*cmd):
    env = {**os.environ, "LC_ALL": "C"}
    return subprocess.run(cmd, capture_output=True, text=True, timeout=20, env=env)

def service_of(pid):
    cgroup = Path(f"/proc/{pid}/cgroup")
    if cgroup.exists():
        found = re.search(r"/(bridget-federation-[A-Za-z0-9@._-]+[.]service)", cgroup.read_text())
        return found[1] if found else None
    for line in run("launchctl", "list").stdout.splitlines():
        part = line.split()
        if len(part) == 3 and part[0] == str(pid) and part[2].startswith("com.bridget.federation."):
            return part[2]
    return None

def relays():
    rows = {}
    listing = run("ps", "-axo", "pid=,etime=,args=")
    if listing.returncode or not listing.stdout.strip():
        raise RuntimeError("Inventaire des relais indisponible.")
    for line in listing.stdout.splitlines():
        m = re.match(r"\s*(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+\S*bridget federation relay-client(?:\s|$)", line)
        if m:
            d, h, mn, s = (int(x or 0) for x in m.groups()[1:])
            rows[int(m[1])] = time.time() - (((d * 24 + h) * 60 + mn) * 60 + s)
    return {pid: (service_of(pid), start) for pid, start in rows.items()}

installed = os.stat(os.path.realpath(Path.home() / ".local/bin/bridget")).st_ctime
relay_slot = None
for pid, (svc, start) in relays().items():
    if start >= installed:
        print(f"RELAY:current:{svc or pid}")
        continue
    if svc is None:
        print(f"RELAY:stale:processus {pid} sans service connu")
        continue
    cmd = (["systemctl", "--user", "restart", svc] if svc.endswith(".service")
           else ["launchctl", "kickstart", "-k", f"gui/{os.getuid()}/{svc}"])
    if relay_slot is None:
        relay_slot = guard("")
    guard("", relay_slot)
    failure = run(*cmd)
    fresh = False
    for _ in range(10):
        time.sleep(1)
        fresh = any(name == svc and new != pid and at >= installed for new, (name, at) in relays().items())
        if fresh:
            break
    print(f"RELAY:{'reloaded' if fresh and failure.returncode == 0 else 'stale'}:{svc}")
PY
"""


def reload_stale_relays(runner: HostRunner) -> list[dict[str, str]]:
    """Relancer les relais d'une machine restés sur l'ancienne version."""
    try:
        res = runner.run(RELAY_RELOAD_SCRIPT, timeout=60)
    except (OSError, subprocess.SubprocessError) as exc:
        return [{"machine_id": runner.machine_id, "state": "unknown", "relay": type(exc).__name__}]
    found = [line.split(":", 2) for line in res.stdout.splitlines() if line.startswith("RELAY:")]
    if res.returncode == 26:
        found.append(["RELAY", "reserved", res.stderr.strip()])
    elif res.returncode != 0:
        found.append(["RELAY", "unknown", f"contrôle interrompu, code {res.returncode}"])
    return [{"machine_id": runner.machine_id, "state": state, "relay": relay} for _, state, relay in found]


def host_already_up_to_date(
    info: dict[str, Any],
    expected_sha: str,
    build_name: str,
    source_sha: str | None = None,
) -> bool:
    if info.get("services_active") is not True:
        return False
    if info.get("os") == "Darwin":
        if info.get("app_build_name") != build_name:
            return False
        if source_sha and info.get("app_source_sha256") == source_sha:
            return True
        return bool(expected_sha and info.get("active_binary_sha256") == expected_sha)
    return bool(expected_sha and info.get("active_binary_sha256") == expected_sha)


def observed_version(info: dict[str, Any], expected: str, build: str) -> dict[str, Any]:
    """La signature Mac change l'empreinte, la sonde lie le service au fichier signé."""
    digest = info.get("active_binary_sha256")
    installed = bool(digest and host_already_up_to_date(
        {**info, "services_active": True}, expected, build, source_sha=expected
    ))
    loaded = installed and info.get("services_active") is True
    return {"candidate_sha256": expected, "observed_sha256": digest,
            "stage": "loaded" if loaded else "installed" if installed else "candidate"}


def post_delivery_ok(result: dict[str, Any], waiting: list[str], info: list[str]) -> bool:
    if (result.get("git_master") or {}).get("status") != "synced":
        return False
    if any(isinstance(v, dict) and v.get("status") == "error" for v in result.values()):
        return False
    sent = (result.get("notifications") or {}).get("sent")
    expected = [(a, "queue") for a in waiting] + [(a, "information") for a in info]
    return isinstance(sent, list) and len(sent) == len(expected) and all(
        isinstance(row, dict) and row.get("status") == "sent"
        and (row.get("to"), row.get("intent")) == target
        for row, target in zip(sent, expected)
    )


def parse_only_machines(raw_only: list[str], discovered: list[str]) -> set[str] | None:
    if not raw_only:
        return None
    requested: list[str] = []
    for entry in raw_only:
        for item in entry.split(","):
            name = item.strip()
            if name:
                requested.append(name)
    if not requested:
        return None
    known = set(discovered)
    unknown = [m for m in requested if m not in known]
    if unknown:
        raise ValueError(
            f"--only contient des machines inconnues dans agents.json : {', '.join(unknown)} "
            f"(connues : {', '.join(discovered)})"
        )
    return set(requested)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build-name", required=True, help="Nom de répertoire de build (ex. 357-fix-r1)")
    parser.add_argument("--linux-bin", type=Path, default=None, help="Chemin local du binaire Linux x86_64")
    parser.add_argument("--macos-bin", type=Path, default=None, help="Chemin local du binaire macOS arm64")
    parser.add_argument("--agents-json", type=Path, default=None, help="Fichier agents.json local (sinon lu sur --master)")
    parser.add_argument("--master", default="cartae", help="machine_id du maître (défaut: cartae)")
    parser.add_argument("--canary", default="ksstore", help="machine_id du worker canari (défaut: ksstore)")
    parser.add_argument("--only", action="append", default=[], help="Limiter le déploiement à une ou plusieurs machines (répétable ou séparées par virgule, ex. --only macbook-m1)")
    parser.add_argument("--force-restart", action="store_true", help="Redéployer et redémarrer même si le binaire actif a déjà le même SHA-256 et ses services actifs")
    parser.add_argument("--drain-timeout", type=int, default=10, help="Attente maximale (s) du Gate natif updates::prepare avant bascule sur le maître (défaut: 10)")
    parser.add_argument("--allow-active-restart", action="store_true", help="Autoriser la bascule courte protégée sur un autre coordinateur (automatique sur Cartae)")
    parser.add_argument("--local-machine", default=None, help="machine_id exécuté en local sans SSH")
    parser.add_argument("--ssh-map", action="append", default=[], help="Override SSH machine_id=alias")
    parser.add_argument("--master-recovery-bin", type=Path, help="Image Linux de secours si le coordinateur précédent ne lit pas les nouveaux formats")
    parser.add_argument("--rollback-policy", choices=("auto", "null"), default="auto")
    parser.add_argument("--backup-db", action="store_true", help="Sauvegarder bridget.db avant redémarrage (automatique avec la bascule courte)")
    parser.add_argument("--keep-db-backups", type=int, default=3, help="Nombre maximal de sauvegardes bridget.db.before-*.bak conservées sur le maître (défaut: 3)")
    parser.add_argument("--post-delivery", action="store_true", help="Exécuter le hook post-livraison (propreté Git, synchro maître, ménage disques, notifications)")
    parser.add_argument("--clean-target", action="store_true", help="Avec --post-delivery, retirer les intermédiaires Cargo locaux vérifiés et inactifs")
    parser.add_argument("--notify-waiting", action="append", default=[], help="UUID d'agent en attente à réveiller après activation (--intent queue)")
    parser.add_argument("--notify-info", action="append", default=[], help="UUID d'agent à informer sans réveil après activation (--intent information)")
    parser.add_argument("--notify-message", default=None, help="Message envoyé aux destinataires --notify-waiting / --notify-info")
    parser.add_argument("--notify-reason", default=None, help="Motif cross-project transmis à bridget send")
    parser.add_argument("--canary-only", action="store_true", help="S'arrêter après validation du lot canari")
    parser.add_argument("--no-smoke", action="store_true", help="Ne pas lancer le test fumée post-déploiement (post-deploy-smoke.py)")
    parser.add_argument("--dry-run", action="store_true", help="Planifier et sonder sans modifier aucun hôte")
    parser.add_argument("--json", action="store_true", help="Afficher le bilan complet au format JSON")
    args = parser.parse_args(argv)
    args.build_name = validate_build_name(args.build_name)
    if args.master_recovery_bin and (args.rollback_policy != "auto" or not args.master_recovery_bin.is_file()):
        parser.error("Le secours exige un fichier existant et le contrôle automatique de compatibilité.")

    ssh_map = parse_ssh_map(args.ssh_map)
    local_machine = args.local_machine or detect_local_machine_id()
    if args.macos_bin and sys.platform == "darwin" and not args.dry_run:
        sign_script = Path(__file__).resolve().parent / "macos_codesign.py"
        if sign_script.is_file():
            sign_res = subprocess.run(
                [sys.executable, str(sign_script), str(args.macos_bin)],
                check=False,
            )
            if sign_res.returncode != 0:
                raise RuntimeError("Échec de la signature macOS stable avant déploiement.")
    linux_sha = sha256_file(args.linux_bin) if args.linux_bin else None
    macos_sha = sha256_file(args.macos_bin) if args.macos_bin else None

    agents_data = load_agents_json(args.agents_json, args.master, ssh_map.get(args.master, args.master))
    machines = discover_enabled_machines(agents_data)
    only_set = parse_only_machines(args.only, machines)
    canary_ids, rest_ids = plan_rollout_order(machines, args.master, args.canary)
    if only_set is not None:
        canary_ids = [m for m in canary_ids if m in only_set]
        rest_ids = [m for m in rest_ids if m in only_set]

    report: dict[str, Any] = {
        "build_name": args.build_name,
        "dry_run": args.dry_run,
        "discovered_machines": machines,
        "versions": {},
        "canary_plan": canary_ids,
        "fleet_plan": rest_ids,
        "activated": [],
        "already_up_to_date": [],
        "unreachable": [],
        "skipped_missing_binary": [],
        "failed": [],
        "canary_ok": False,
    }

    macos_app_bundle_cache: dict[str, Any] = {}

    def ensure_macos_app_bundle(stage_root: Path) -> tuple[Path | None, Path, str]:
        assert args.macos_bin is not None
        assert macos_sha is not None
        if sys.platform != "darwin" or args.dry_run:
            return None, args.macos_bin, macos_sha
        if "prepared" not in macos_app_bundle_cache:
            tar_path, signed_exec, signed_sha = prepare_macos_app_bundle_tar(
                args.macos_bin,
                args.build_name,
                stage_root,
            )
            macos_app_bundle_cache["prepared"] = (tar_path, signed_exec, signed_sha)
        return macos_app_bundle_cache["prepared"]

    def run_phase(ids: list[str], phase: str, stage_root: Path) -> bool:
        ok = True
        for mid in ids:
            runner = HostRunner(
                machine_id=mid,
                ssh_alias=ssh_map.get(mid, mid),
                is_local=(mid == local_machine),
            )
            info = probe_host(runner, is_master=(mid == args.master))
            if not info.get("reachable"):
                report["unreachable"].append({"machine_id": mid, "phase": phase, "error": info.get("error")})
                if mid == args.master:
                    ok = False
                continue
            src = select_binary_for_host(info, args.linux_bin, args.macos_bin)
            if src is None:
                report["skipped_missing_binary"].append(
                    {"machine_id": mid, "os": info.get("os"), "arch": info.get("arch")}
                )
                continue
            pre_sha = linux_sha if src == args.linux_bin else macos_sha
            report["versions"][mid] = observed_version(info, pre_sha, args.build_name)
            report["versions"][mid]["platform"] = (info["os"], info["arch"])
            if (
                not args.force_restart
                and not args.dry_run
                and pre_sha is not None
                and host_already_up_to_date(
                    info,
                    pre_sha,
                    args.build_name,
                    source_sha=(macos_sha if src == args.macos_bin else None),
                )
            ):
                report["already_up_to_date"].append(
                    {
                        "machine_id": mid,
                        "phase": phase,
                        "os": info.get("os"),
                        "arch": info.get("arch"),
                        "sha256": pre_sha,
                        "status": "already_up_to_date",
                    }
                )
                continue
            macos_app_tar: Path | None = None
            if src == args.linux_bin:
                expected_sha = linux_sha
            else:
                macos_app_tar, src, expected_sha = ensure_macos_app_bundle(stage_root)
            assert expected_sha is not None
            try:
                active_restart = mid == args.master and (mid == "cartae" or args.allow_active_restart)
                deploy_kwargs: dict[str, Any] = {
                    "runner": runner,
                    "coordinator": HostRunner(args.master, ssh_map.get(args.master, args.master), args.master == local_machine),
                    "info": info,
                    "src_binary": src,
                    "expected_sha": expected_sha,
                    "build_name": args.build_name,
                    "is_master": (mid == args.master),
                    "backup_db": args.backup_db or active_restart,
                    "rollback_policy": args.rollback_policy,
                    "dry_run": args.dry_run,
                    "keep_db_backups": args.keep_db_backups,
                    "drain_timeout_secs": args.drain_timeout,
                    "allow_active_restart": active_restart,
                }
                if mid == args.master and args.master_recovery_bin is not None:
                    deploy_kwargs["recovery_bin"] = args.master_recovery_bin
                if macos_app_tar is not None:
                    deploy_kwargs["macos_app_tar"] = macos_app_tar
                result = deploy_one_host(**deploy_kwargs)
                result["phase"] = phase
                report["activated"].append(result)
                if not args.dry_run:
                    report["versions"][mid]["stage"] = "activation_requested"
            except Exception as exc:
                report["failed"].append({"machine_id": mid, "phase": phase, "error": str(exc)})
                ok = False
                if phase == "canary":
                    return False
        return ok

    with tempfile.TemporaryDirectory(prefix="bridget-app-stage-") as stage_tmp:
        stage_root = Path(stage_tmp)
        if args.master not in machines and not only_set:
            report["failed"].append({"machine_id": args.master, "phase": "inventory",
                                     "error": "Coordinateur absent du parc actif. Vérifiez le registre."})
            canary_ok = False
        else:
            canary_ok = run_phase(canary_ids, "canary", stage_root)
        report["canary_ok"] = canary_ok
        if canary_ok and not args.canary_only:
            run_phase(rest_ids, "fleet", stage_root)

    # Une intervention ciblée peut réussir sans constituer une livraison.
    expected = set(machines) | {args.master}
    seen = {item["machine_id"] for key in ("activated", "already_up_to_date") for item in report[key]}
    report["remaining_machines"] = sorted(expected - seen)
    phase_ok = canary_ok and not any(report[k] for k in ("failed", "unreachable", "skipped_missing_binary"))
    full_run = phase_ok and not report["remaining_machines"] and not args.dry_run and not args.canary_only
    smoke_ok = False
    if full_run and not args.no_smoke:
        # Avant les contrôles de santé : ils prouvent aussi le retour des liaisons.
        report["relays"] = [
            relay
            for mid in sorted(seen)
            for relay in reload_stale_relays(HostRunner(mid, ssh_map.get(mid, mid), mid == local_machine))
        ]
        # Un lien installé et un processus chargé peuvent diverger après la bascule.
        for mid in sorted(seen):
            runner = HostRunner(mid, ssh_map.get(mid, mid), mid == local_machine)
            prior = report["versions"][mid]
            try:
                current = probe_host(runner, is_master=(mid == args.master))
            except (OSError, subprocess.SubprocessError, ValueError):
                current = {}
            if current.get("reachable") is True and (current.get("os"), current.get("arch")) == prior["platform"]:
                prior.update(observed_version(current, prior["candidate_sha256"], args.build_name))
            else:
                prior.update(stage="unknown", observed_sha256=None)
            if prior["stage"] != "loaded":
                report["failed"].append({"machine_id": mid, "phase": "version",
                                         "error": "La version chargée reste à vérifier."})
                phase_ok = False
                continue
            # Même un poste déjà chargé doit conserver un état de retour
            # lisible. Une référence non confirmée interdit la clôture.
            try:
                activated = next((row for row in report["activated"] if row["machine_id"] == mid), None)
                target = read_rollback_pointer(
                    runner, activated.get("observed_rollback") if activated else None,
                    preserve=activated is None and args.rollback_policy == "auto")
                if target and target in (current.get("active_binary"), current.get("previous_archive_binary")):
                    raise RuntimeError("Le retour désigne la version active.")
                prior["observed_rollback"] = target
            except (RuntimeError, OSError, subprocess.SubprocessError, ValueError):
                report["failed"].append({"machine_id": mid, "phase": "rollback",
                                         "error": "Vérifier la référence de retour et conserver les images."})
                phase_ok = False
        for relay in report["relays"]:
            if relay["state"] not in {"current", "reloaded"}:
                report["failed"].append({"machine_id": relay["machine_id"], "phase": "relay", "error": relay["relay"]})
                phase_ok = False
        if not phase_ok:
            report["remaining_machines"] = sorted({row["machine_id"] for row in report["failed"]})

    if full_run and phase_ok and not args.no_smoke:
        import importlib.util as _ilu_smoke

        smoke_path = Path(__file__).resolve().parent / "post-deploy-smoke.py"
        if smoke_path.is_file():
            spec_smoke = _ilu_smoke.spec_from_file_location("bridget_post_deploy_smoke", smoke_path)
            assert spec_smoke and spec_smoke.loader
            smoke_mod = _ilu_smoke.module_from_spec(spec_smoke)
            spec_smoke.loader.exec_module(smoke_mod)
            expected_id = args.build_name if re.fullmatch(r"[a-f0-9]{12}", args.build_name) else None
            smoke_res = smoke_mod.run_smoke(master_ssh=ssh_map.get(args.master, args.master),
                                            expected_build_id=expected_id)
            report["smoke"] = smoke_res
            ids = [row.get("build_id") for row in smoke_res.get("checks", [])
                   if row.get("name") == "daemon_status" and row.get("ok") is True]
            smoke_ok = (smoke_res.get("ok") is True and len(ids) == 1 and bool(ids[0])
                        and (expected_id is None or ids[0] == expected_id))
        if smoke_ok:
            for mid in seen:
                report["versions"][mid]["stage"] = "verified"
        else:
            report["remaining_machines"] = sorted(seen)
    report["delivery_complete"] = full_run and smoke_ok and phase_ok
    run_hook = args.post_delivery or bool(args.notify_waiting) or bool(args.notify_info)
    if report["delivery_complete"] and run_hook:
        import importlib.util as _ilu

        hook_path = Path(__file__).resolve().parent / "post-delivery.py"
        spec = _ilu.spec_from_file_location("bridget_post_delivery", hook_path)
        assert spec and spec.loader
        post_mod = _ilu.module_from_spec(spec)
        spec.loader.exec_module(post_mod)
        temp_bins = [p for p in (args.linux_bin, args.macos_bin) if p is not None]
        report["post_delivery"] = post_mod.run_post_delivery(
            repo_root=Path(__file__).resolve().parent.parent,
            build_name=args.build_name,
            master_ssh=ssh_map.get(args.master, args.master),
            keep_db_backups=args.keep_db_backups,
            clean_target=args.clean_target,
            temp_bin_paths=temp_bins,
            waiting_agents=args.notify_waiting,
            info_agents=args.notify_info,
            notify_message=args.notify_message,
            notify_reason=args.notify_reason,
            dry_run=False,
        )

        if not post_delivery_ok(report["post_delivery"], args.notify_waiting, args.notify_info):
            report["delivery_complete"] = False
            report["failed"].append({"machine_id": args.master, "phase": "post_delivery",
                                     "error": "Vérifiez la synchronisation et les avis déjà envoyés avant toute reprise."})

    if report["delivery_complete"]:
        master_alias = ssh_map.get(args.master, args.master)
        deployed_build_id = None
        for chk in (report.get("smoke") or {}).get("checks") or []:
            if chk.get("name") == "daemon_status" and chk.get("build_id"):
                deployed_build_id = str(chk["build_id"])
                break
        if deployed_build_id:
            try:
                res_inc = subprocess.run(
                    [
                        "ssh",
                        "-o",
                        "ConnectTimeout=5",
                        master_alias,
                        # SSH recolle ses arguments avec des espaces : la commande doit
                        # former un seul argument cité, sinon bash -lc ne reçoit que python3.
                        "bash -lc "
                        + shlex.quote(
                            f'python3 "$HOME/10.Scripts/64.bridget/scripts/incident-registry.py" resolve-deployed --build-id {shlex.quote(deployed_build_id)}'
                        ),
                    ],
                    capture_output=True,
                    text=True,
                    timeout=12,
                    check=False,
                )
                if res_inc.returncode == 0 and res_inc.stdout.strip():
                    report["resolved_incidents"] = json.loads(res_inc.stdout)
                else:
                    print(
                        f"[deploy-fleet] clôture des incidents non confirmée (code {res_inc.returncode}) : "
                        f"{(res_inc.stderr or res_inc.stdout).strip()[:200]}",
                        file=sys.stderr,
                    )
            except (OSError, subprocess.SubprocessError, json.JSONDecodeError) as exc:
                print(f"[deploy-fleet] clôture des incidents non confirmée : {exc}", file=sys.stderr)

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"[deploy-fleet] build={args.build_name} dry_run={args.dry_run} canary_ok={canary_ok}")
        for item in report["activated"]:
            print(
                f"  OK [{item['phase']}] {item['machine_id']} ({item['os']}/{item['arch']}) "
                f"services={item['services']} rollback={item.get('rollback')}"
            )
        for item in report["already_up_to_date"]:
            print(
                f"  DEJA A JOUR [{item['phase']}] {item['machine_id']} ({item['os']}/{item['arch']}) "
                f"sha256 identique, services actifs (aucun redemarrage)"
            )
        for item in report["unreachable"]:
            print(f"  INJOIGNABLE [{item['phase']}] {item['machine_id']} : {item['error']}")
        for item in report["skipped_missing_binary"]:
            print(f"  IGNORE (binaire absent) {item['machine_id']} ({item['os']}/{item['arch']})")
        for item in report["failed"]:
            print(f"  ECHEC [{item['phase']}] {item['machine_id']} : {item['error']}")
        for relay in report.get("relays", []):
            label = {
                "reloaded": "relancé avec la nouvelle version",
                "current": "déjà à jour",
                "stale": "RESTÉ ANCIEN, à relancer",
                "reserved": "poste réservé, relance différée",
            }.get(relay["state"], "ÉTAT INCONNU, à vérifier")
            print(f"  RELAIS {relay['machine_id']} {relay['relay']} : {label}")
        if "smoke" in report:
            sm = report["smoke"]
            label = "OK" if sm.get("ok") else f"ECHEC ({', '.join(sm.get('failed') or [])})"
            print(f"  SMOKE {label} ({sm.get('passed_count')}/{sm.get('total_count')})")

        if report["remaining_machines"]:
            print("  Livraison incomplète. Machines restantes : " + ", ".join(report["remaining_machines"]))
    # Les opérations techniques ciblées sans clôture gardent leur propre code de sortie.
    if not phase_ok or (full_run and not args.no_smoke and not smoke_ok):
        return 1
    if run_hook and not args.dry_run and not report["delivery_complete"]:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
