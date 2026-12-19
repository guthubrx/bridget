#!/usr/bin/env python3
"""Test fumee post-deploiement 0-jeton pour Bridget.

Execute 6 controles rapides (2 a 5 s, aucun jeton LLM, aucune mutation des
registres de production, aucun redemarrage de T3 Code) :
1. Sante du daemon (bridget status --json) et build_id actif.
2. Console web locale HTTP 200 (sur macOS) ou service console sur le maitre.
3. Pointeurs rollback valides dans update-host-state.json (local et maitre).
4. Preparation de depot Git neuf meme machine (prepare-project.py) en dossier
   temporaire isole (succes avec origin, refus propre sans origin).
5. Verification binaire actif (bridget --version / formats) et detection ExFAT
   (/Volumes/8TB2 si monte) + etat du timer sentinelle sur le maitre.
6. Routabilite flotte : chaque machine active dans machine_policies du maitre
   est connue du coordinateur local et dispose d'un lien federation installe.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tempfile
from typing import Any
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_CONSOLE_URL = "http://127.0.0.1:4747/"
DEFAULT_LOCAL_UPDATE_STATE = Path.home() / ".cache" / "bridget-core" / "update-host-state.json"
DEFAULT_REMOTE_UPDATE_STATE = "/home/moi/.cache/bridget-core/update-host-state.json"
DEFAULT_REMOTE_MASTER_REGISTRY = "/home/moi/.cache/bridget-core/agents.json"
DEFAULT_LOCAL_COORDINATOR_REGISTRY = Path.home() / ".cache" / "bridget-core" / "worker-monordinateur-agents.json"
DEFAULT_LOCAL_FEDERATION_DIR = Path.home() / ".local" / "share" / "bridget-federation"


def _run_cmd(cmd: list[str], timeout: int = 10) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def check_daemon_status(
    bridget_bin: str,
    expected_build_id: str | None = None,
) -> dict[str, Any]:
    try:
        proc = _run_cmd([bridget_bin, "status", "--json"], timeout=8)
    except (OSError, subprocess.SubprocessError) as exc:
        return {"name": "daemon_status", "ok": False, "error": str(exc)}
    if proc.returncode != 0:
        return {
            "name": "daemon_status",
            "ok": False,
            "error": (proc.stderr or proc.stdout).strip()[:300] or f"exit_{proc.returncode}",
        }
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        return {"name": "daemon_status", "ok": False, "error": f"invalid_json: {exc}"}

    running = data.get("running") is True
    build_id = str(data.get("build_id") or "").strip()
    ok = running and bool(build_id)
    if expected_build_id and build_id != expected_build_id:
        ok = False
    return {
        "name": "daemon_status",
        "ok": ok,
        "running": running,
        "build_id": build_id,
        "expected_build_id": expected_build_id,
        "daemon_host": data.get("daemon_host"),
        "connected_agents": data.get("connected_agents"),
    }


def check_console_http(
    url: str | None = DEFAULT_CONSOLE_URL,
    timeout: float = 3.0,
    master_ssh: str | None = None,
) -> dict[str, Any]:
    if not url:
        return {"name": "console_http", "ok": True, "skipped": True, "reason": "disabled"}
    if sys.platform != "darwin" and url == DEFAULT_CONSOLE_URL:
        return {"name": "console_http", "ok": True, "skipped": True, "reason": "non_macos_host"}
    # Si la console locale macOS est volontairement desactivee (console centrale sur cartae),
    # verifier bridget-console.service sur le maitre au lieu d'echouer sur 127.0.0.1:4747.
    local_plist = Path.home() / "Library" / "LaunchAgents" / "com.bridget.console.plist"
    if sys.platform == "darwin" and url == DEFAULT_CONSOLE_URL and not local_plist.exists():
        if master_ssh:
            try:
                proc = subprocess.run(
                    [
                        "ssh",
                        "-o",
                        "BatchMode=yes",
                        "-o",
                        "ConnectTimeout=5",
                        master_ssh,
                        "systemctl --user is-active bridget-console.service",
                    ],
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                )
                active = proc.returncode == 0 and proc.stdout.strip() == "active"
                return {
                    "name": "console_http",
                    "ok": active,
                    "mode": "master_systemd",
                    "master_ssh": master_ssh,
                    "service_state": proc.stdout.strip() or proc.stderr.strip(),
                }
            except (OSError, subprocess.SubprocessError) as exc:
                return {"name": "console_http", "ok": False, "mode": "master_systemd", "error": str(exc)}
        return {"name": "console_http", "ok": True, "skipped": True, "reason": "local_console_disabled"}
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https"):
        return {"name": "console_http", "ok": False, "url": url, "error": f"unsupported_scheme:{parsed.scheme}"}
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:  # noqa: S310 - schéma http/https vérifié ci-dessus
            code = int(getattr(resp, "status", 0) or resp.getcode())
            return {"name": "console_http", "ok": code == 200, "url": url, "http_status": code}
    except (urllib.error.URLError, OSError, TimeoutError) as exc:
        return {"name": "console_http", "ok": False, "url": url, "error": str(exc)}


def _inspect_local_rollback(state_path: Path) -> dict[str, Any]:
    if not state_path.exists():
        return {"ok": False, "error": f"missing_state:{state_path}"}
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return {"ok": False, "error": f"unreadable_state:{exc}"}
    rollback = data.get("rollback")
    if isinstance(rollback, dict):
        target = str(rollback.get("binary") or rollback.get("path") or rollback.get("executable") or "").strip()
    elif isinstance(rollback, str):
        target = rollback.strip()
    else:
        target = ""
    if not target:
        return {"ok": False, "error": "empty_rollback_pointer", "raw_rollback": rollback}
    target_path = Path(target)
    exists = target_path.is_file() and os.access(target_path, os.X_OK)
    return {"ok": exists, "rollback": target, "executable": exists}


def _inspect_remote_rollback(master_ssh: str, remote_state_path: str = DEFAULT_REMOTE_UPDATE_STATE) -> dict[str, Any]:
    script = (
        "import json, os, sys\n"
        "p = sys.argv[1]\n"
        "d = json.load(open(p, encoding='utf-8'))\n"
        "rb = d.get('rollback')\n"
        "if isinstance(rb, dict):\n"
        "    t = rb.get('binary') or rb.get('path') or rb.get('executable') or ''\n"
        "elif isinstance(rb, str):\n"
        "    t = rb\n"
        "else:\n"
        "    t = ''\n"
        "ok = bool(t) and os.path.isfile(t) and os.access(t, os.X_OK)\n"
        "print(json.dumps({'ok': ok, 'rollback': t, 'executable': ok}))\n"
    )
    try:
        proc = subprocess.run(
            ["ssh", "-o", "ConnectTimeout=5", master_ssh, "python3", "-", remote_state_path],
            input=script,
            capture_output=True,
            text=True,
            timeout=12,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return {"ok": False, "error": str(exc)}
    if proc.returncode != 0:
        return {"ok": False, "error": (proc.stderr or proc.stdout).strip()[:250] or f"ssh_exit_{proc.returncode}"}
    try:
        return json.loads(proc.stdout.strip())
    except json.JSONDecodeError as exc:
        return {"ok": False, "error": f"invalid_remote_json:{exc}"}


def check_rollback_pointers(
    local_state_path: Path = DEFAULT_LOCAL_UPDATE_STATE,
    master_ssh: str | None = None,
) -> dict[str, Any]:
    local_res = _inspect_local_rollback(local_state_path)
    details: dict[str, Any] = {"local": local_res}
    overall_ok = bool(local_res.get("ok"))
    if master_ssh:
        remote_res = _inspect_remote_rollback(master_ssh)
        details["master"] = remote_res
        overall_ok = overall_ok and bool(remote_res.get("ok"))
    return {"name": "rollback_pointers", "ok": overall_ok, "details": details}


def check_same_host_git_prepare(prepare_script: Path) -> dict[str, Any]:
    if not prepare_script.is_file():
        return {"name": "same_host_git_prepare", "ok": False, "error": f"missing_script:{prepare_script}"}
    spec = importlib.util.spec_from_file_location("bridget_prepare_project_smoke", prepare_script)
    if not spec or not spec.loader:
        return {"name": "same_host_git_prepare", "ok": False, "error": "import_spec_failed"}
    prep = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(prep)

    git_env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    git_env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)

    def make_repo(repo: Path, remote_url: str | None) -> str:
        repo.mkdir(parents=True)
        for cmd in (
            ["git", "init"],
            ["git", "config", "user.email", "smoke@example.invalid"],
            ["git", "config", "user.name", "Smoke"],
        ):
            subprocess.run(cmd, cwd=repo, env=git_env, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        (repo / "README.md").write_text("smoke\n", encoding="utf-8")
        subprocess.run(["git", "add", "README.md"], cwd=repo, env=git_env, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        subprocess.run(["git", "commit", "-m", "init"], cwd=repo, env=git_env, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if remote_url:
            subprocess.run(["git", "remote", "add", "origin", remote_url], cwd=repo, env=git_env, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        return subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=repo, env=git_env, check=True, stdout=subprocess.PIPE
        ).stdout.decode().strip()

    try:
        with tempfile.TemporaryDirectory(prefix="bridget-smoke-prep-") as tmp:
            root = Path(tmp).resolve()
            reg_dir = root / "reg"
            reg_dir.mkdir(mode=0o700)
            reg_path = reg_dir / "agents.json"
            reg_path.write_text(
                json.dumps(
                    {
                        "machines": {
                            "smoke-host": {
                                "enabled": True,
                                "worker_id": "worker-smoke",
                                "provisioning_revision": 1,
                                "credential_fingerprint": "a" * 64,
                                "mappings": {},
                            }
                        }
                    }
                ),
                encoding="utf-8",
            )
            os.chmod(reg_path, 0o600)

            repo_ok = root / "repo-with-origin"
            head_ok = make_repo(repo_ok, "https://example.invalid/org/smoke-repo.git")
            res_ok = prep.prepare(
                {
                    "registry": str(reg_path),
                    "machine_id": "smoke-host",
                    "origin_host": "smoke-host",
                    "source_root": str(repo_ok),
                    "cwd": str(repo_ok),
                    "commit": head_ok,
                    "project_id": None,
                    "origin_worker_registry": True,
                    "objects_only": True,
                }
            )
            case_ok = (
                not res_ok.get("needs_bundle")
                and str(res_ok.get("project_id") or "").startswith("auto-")
                and res_ok.get("mapping", {}).get("remote_root") == str(repo_ok)
            )

            repo_no_origin = root / "repo-no-origin"
            head_no = make_repo(repo_no_origin, None)
            refused_code = None
            try:
                prep.prepare(
                    {
                        "registry": str(reg_path),
                        "machine_id": "smoke-host",
                        "origin_host": "smoke-host",
                        "source_root": str(repo_no_origin),
                        "cwd": str(repo_no_origin),
                        "commit": head_no,
                        "project_id": None,
                        "origin_worker_registry": True,
                        "objects_only": True,
                    }
                )
            except prep.Refused as exc:
                refused_code = str(exc)

            case_refused = refused_code == "project_preparation_git_remote_missing"
            return {
                "name": "same_host_git_prepare",
                "ok": bool(case_ok and case_refused),
                "with_origin_ok": bool(case_ok),
                "without_origin_refusal": refused_code,
            }
    except Exception as exc:
        return {"name": "same_host_git_prepare", "ok": False, "error": str(exc)}


def check_binary_and_environment(
    bridget_bin: str,
    exfat_probe_path: Path = Path("/Volumes/8TB2"),
    master_ssh: str | None = None,
) -> dict[str, Any]:
    details: dict[str, Any] = {}
    ok = True
    try:
        ver = _run_cmd([bridget_bin, "--version"], timeout=5)
        details["version_ok"] = ver.returncode == 0
        details["version"] = (ver.stdout or ver.stderr).strip()[:120]
        ok = ok and (ver.returncode == 0)
    except (OSError, subprocess.SubprocessError) as exc:
        details["version_ok"] = False
        details["version_error"] = str(exc)
        ok = False

    try:
        nonce = secrets.token_hex(16)
        fmt = _run_cmd([bridget_bin, "formats", "report", "--nonce", nonce], timeout=5)
        fmt_ok = False
        if fmt.returncode == 0 and fmt.stdout.strip():
            fmt_data = json.loads(fmt.stdout)
            fmt_ok = fmt_data.get("nonce") == nonce and bool(fmt_data.get("reads"))
            details["formats_count"] = len(fmt_data.get("reads") or [])
        details["formats_ok"] = fmt_ok
        ok = ok and fmt_ok
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError) as exc:
        details["formats_ok"] = False
        details["formats_error"] = str(exc)
        ok = False

    if sys.platform == "darwin" and exfat_probe_path.exists():
        try:
            mnt = _run_cmd(["mount"], timeout=5)
            fs_line = next(
                (line for line in mnt.stdout.splitlines() if f" on {exfat_probe_path} " in line),
                "",
            )
            details["exfat_volume"] = {
                "path": str(exfat_probe_path),
                "detected_exfat": "exfat" in fs_line.lower(),
                "mount_line": fs_line[:160],
            }
        except (OSError, subprocess.SubprocessError) as exc:
            details["exfat_volume"] = {"path": str(exfat_probe_path), "error": str(exc)}
    else:
        details["exfat_volume"] = {"path": str(exfat_probe_path), "skipped": True}

    if master_ssh:
        try:
            timer = _run_cmd(
                [
                    "ssh",
                    "-o",
                    "ConnectTimeout=5",
                    master_ssh,
                    "systemctl --user is-active bridget-incident-sentinel.timer 2>/dev/null || true",
                ],
                timeout=10,
            )
            details["sentinel_timer"] = timer.stdout.strip().splitlines()[0] if timer.stdout.strip() else "inactive"
        except (OSError, subprocess.SubprocessError) as exc:
            details["sentinel_timer"] = f"probe_error:{exc}"

    return {"name": "binary_and_environment", "ok": ok, "details": details}


def _evaluate_fleet_routability(
    master_info: dict[str, Any],
    local_machines: set[str] | None,
    local_links: list[str] | None,
    local_machine_id: str | None = None,
) -> dict[str, Any]:
    machines = master_info.get("machines") or {}
    machine_policies = master_info.get("machine_policies") or {}
    conn_machines = set(master_info.get("connection_machines") or [])

    routed_machines = sorted(m for m, enabled in machine_policies.items() if enabled is True)
    unrouted_enabled = sorted(
        m
        for m, enabled in machines.items()
        if enabled is True and m in conn_machines and not machine_policies.get(m)
    )
    problems: list[str] = []
    if not routed_machines:
        problems.append("no_routed_machines_in_master_policy")

    for machine_id in routed_machines:
        if machines.get(machine_id) is not True:
            problems.append(f"master_machine_disabled_or_missing:{machine_id}")
        if local_machines is not None and machine_id not in local_machines:
            problems.append(f"local_registry_missing_machine:{machine_id}")
        if (
            local_links is not None
            and machine_id != local_machine_id
            and not any(
                link == machine_id or link.startswith(f"{machine_id}-") or f"-{machine_id}" in link
                for link in local_links
            )
        ):
            problems.append(f"local_federation_link_missing:{machine_id}")

    return {
        "name": "fleet_routability",
        "ok": len(problems) == 0,
        "routed_machines": routed_machines,
        "unrouted_enabled_machines": unrouted_enabled,
        "problems": problems,
    }


def check_fleet_routability(
    master_ssh: str | None = None,
    remote_registry_path: str = DEFAULT_REMOTE_MASTER_REGISTRY,
    local_registry_path: Path = DEFAULT_LOCAL_COORDINATOR_REGISTRY,
    local_federation_dir: Path = DEFAULT_LOCAL_FEDERATION_DIR,
) -> dict[str, Any]:
    if not master_ssh:
        return {"name": "fleet_routability", "ok": True, "skipped": True, "reason": "no_master_ssh"}
    script = (
        "import json, sys\n"
        "d = json.load(open(sys.argv[1], encoding='utf-8'))\n"
        "machines = {k: bool(v.get('enabled', True)) for k, v in (d.get('machines') or {}).items() if isinstance(v, dict)}\n"
        "rp = d.get('routing_policy') or {}\n"
        "mps = {k: bool(v.get('enabled', False)) for k, v in (rp.get('machine_policies') or {}).items() if isinstance(v, dict)}\n"
        "conns = sorted({c.get('machine_id') for c in (rp.get('connections') or []) if isinstance(c, dict) and c.get('enabled') and c.get('machine_id')})\n"
        "print(json.dumps({'machines': machines, 'machine_policies': mps, 'connection_machines': conns}))\n"
    )
    try:
        proc = subprocess.run(
            ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", master_ssh, "python3", "-", remote_registry_path],
            input=script,
            capture_output=True,
            text=True,
            timeout=12,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return {"name": "fleet_routability", "ok": False, "error": str(exc)}
    if proc.returncode != 0:
        return {
            "name": "fleet_routability",
            "ok": False,
            "error": (proc.stderr or proc.stdout).strip()[:250] or f"ssh_exit_{proc.returncode}",
        }
    try:
        master_info = json.loads(proc.stdout.strip())
    except json.JSONDecodeError as exc:
        return {"name": "fleet_routability", "ok": False, "error": f"invalid_master_json:{exc}"}

    local_machines: set[str] | None = None
    local_machine_id: str | None = None
    if local_registry_path.is_file():
        try:
            local_reg = json.loads(local_registry_path.read_text(encoding="utf-8"))
            local_machines = set((local_reg.get("machines") or {}).keys())
            stem = local_registry_path.name
            if stem.startswith("worker-") and stem.endswith("-agents.json"):
                local_machine_id = stem[len("worker-") : -len("-agents.json")]
        except (OSError, json.JSONDecodeError) as exc:
            return {"name": "fleet_routability", "ok": False, "error": f"unreadable_local_registry:{exc}"}

    local_links: list[str] | None = None
    if local_federation_dir.is_dir():
        links: list[str] = []
        for entry in sorted(local_federation_dir.iterdir()):
            cfg = entry / "config"
            if not (entry.is_dir() and cfg.is_file()):
                continue
            label = entry.name
            try:
                for line in cfg.read_text(encoding="utf-8").splitlines():
                    if line.startswith("label="):
                        val = line.split("=", 1)[1].strip()
                        if val:
                            label = val
                        break
            except OSError:
                pass
            links.append(label)
        local_links = links

    return _evaluate_fleet_routability(
        master_info,
        local_machines=local_machines,
        local_links=local_links,
        local_machine_id=local_machine_id,
    )


def run_smoke(
    *,
    bridget_bin: str | None = None,
    expected_build_id: str | None = None,
    console_url: str | None = DEFAULT_CONSOLE_URL,
    local_update_state: Path = DEFAULT_LOCAL_UPDATE_STATE,
    master_ssh: str | None = None,
    prepare_script: Path | None = None,
) -> dict[str, Any]:
    binary = bridget_bin or shutil.which("bridget") or str(Path.home() / ".local/bin/bridget")
    prep_path = prepare_script or (Path(__file__).resolve().parent / "prepare-project.py")

    checks = [
        check_daemon_status(binary, expected_build_id=expected_build_id),
        check_console_http(console_url, master_ssh=master_ssh),
        check_rollback_pointers(local_state_path=local_update_state, master_ssh=master_ssh),
        check_same_host_git_prepare(prep_path),
        check_binary_and_environment(binary, master_ssh=master_ssh),
        check_fleet_routability(master_ssh=master_ssh),
    ]
    failed = [c["name"] for c in checks if not c.get("ok")]
    return {
        "ok": len(failed) == 0,
        "passed_count": len(checks) - len(failed),
        "total_count": len(checks),
        "failed": failed,
        "checks": checks,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bridget-bin", default=None, help="Chemin du binaire bridget")
    parser.add_argument("--expected-build-id", default=None, help="build_id attendu sur le daemon")
    parser.add_argument("--console-url", default=DEFAULT_CONSOLE_URL, help="URL de la console locale")
    parser.add_argument("--skip-console", action="store_true", help="Ignorer la verification HTTP console")
    parser.add_argument("--local-update-state", type=Path, default=DEFAULT_LOCAL_UPDATE_STATE)
    parser.add_argument("--master", default="cartae", help="Alias SSH du maitre (vide pour desactiver)")
    parser.add_argument("--json", action="store_true", help="Sortie JSON complete")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    master = args.master.strip() if args.master else None
    report = run_smoke(
        bridget_bin=args.bridget_bin,
        expected_build_id=args.expected_build_id,
        console_url=None if args.skip_console else args.console_url,
        local_update_state=args.local_update_state,
        master_ssh=master,
    )
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        status = "OK" if report["ok"] else "ECHEC"
        print(f"[post-deploy-smoke] {status} ({report['passed_count']}/{report['total_count']})")
        for chk in report["checks"]:
            mark = "OK" if chk.get("ok") else "KO"
            extra = " (skip)" if chk.get("skipped") else ""
            print(f"  - {mark} {chk['name']}{extra}")
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
