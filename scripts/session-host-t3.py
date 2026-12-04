#!/usr/bin/env python3
"""Adaptateur generique d'hebergeur de session (session_host) pour T3 Code local.

Separation stricte des responsabilites :
- Le coeur Bridget (incident-registry.py, incident-sentinel.py, maintainer-wake.py)
  ne contient aucune dependance a T3 Code.
- Cet adaptateur est un client externe qui sonde en lecture seule l'interface
  locale (~/.t3/userdata/server-runtime.json), publie son heartbeat generique
  `session_host` sur `cartae` tant que l'interface tourne, et execute les
  demandes `session_open_requests` via `bridget t3 open-session`.
- Si l'interface locale est fermee, l'adaptateur cesse son heartbeat (expiration
  automatique apres 45 s) et Bridget se rabat sur son lanceur headless natif.
- Ne redemarre ni ne modifie jamais T3 Code.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time
from typing import Any

DEFAULT_T3_RUNTIME = Path.home() / ".t3" / "userdata" / "server-runtime.json"
DEFAULT_MASTER = "cartae"
DEFAULT_REMOTE_REGISTRY = "/home/moi/10.Scripts/64.bridget/scripts/incident-registry.py"
DEFAULT_HOST_ID = "interactive-monordinateur"
DEFAULT_MACHINE_ID = "monordinateur"
DEFAULT_PROJECTS = ["bridget"]
DEFAULT_TTL_SECS = 45
DEFAULT_POLL_SECS = 5
DEFAULT_HEARTBEAT_SECS = 15


def is_local_t3_reachable(runtime_path: Path = DEFAULT_T3_RUNTIME) -> tuple[bool, str]:
    if not runtime_path.is_file():
        return False, "runtime_file_missing"
    try:
        data = json.loads(runtime_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return False, f"runtime_unreadable:{exc}"
    pid = data.get("pid")
    host = str(data.get("host") or "127.0.0.1").strip()
    port = int(data.get("port") or 0)
    if not isinstance(pid, int) or pid <= 0 or port <= 0:
        return False, "runtime_invalid_fields"
    if host not in ("127.0.0.1", "localhost", "::1"):
        return False, f"runtime_non_loopback:{host}"
    try:
        os.kill(pid, 0)
    except OSError:
        return False, f"runtime_stale_pid:{pid}"
    try:
        with socket.create_connection((host, port), timeout=1.5):
            return True, f"online:{host}:{port}"
    except OSError as exc:
        return False, f"port_unreachable:{exc}"


def _call_registry(
    args_list: list[str],
    *,
    master_ssh: str | None = DEFAULT_MASTER,
    local_registry: Path | None = None,
    local_db: Path | None = None,
    timeout: int = 12,
) -> dict[str, Any]:
    if local_registry is not None and local_db is not None:
        cmd = [sys.executable, str(local_registry), "--db", str(local_db), *args_list]
    elif master_ssh:
        cmd = [
            "ssh",
            "-o",
            "ConnectTimeout=5",
            master_ssh,
            "python3",
            DEFAULT_REMOTE_REGISTRY,
            *args_list,
        ]
    else:
        raise ValueError("master_ssh or (local_registry, local_db) required")

    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout).strip()[:300] or f"registry_exit_{proc.returncode}")
    return json.loads(proc.stdout) if proc.stdout.strip() else {}


def open_t3_session(
    *,
    bridget_bin: str,
    cwd: str,
    title: str,
    prompt: str,
) -> dict[str, Any]:
    cmd = [
        bridget_bin,
        "t3",
        "open-session",
        "--project-root",
        cwd,
        "--title",
        title,
        "--prompt",
        prompt,
        "--json",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=25, check=False)
    if proc.returncode != 0:
        return {
            "ok": False,
            "error": (proc.stderr or proc.stdout).strip()[:300] or f"open_session_exit_{proc.returncode}",
        }
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        return {"ok": False, "error": f"invalid_json:{exc}"}
    return {
        "ok": bool(data.get("ok")),
        "session_ref": data.get("thread_id"),
        "error": data.get("error"),
    }


def run_once(
    *,
    host_id: str,
    machine_id: str,
    projects: list[str],
    ttl_secs: int,
    runtime_path: Path,
    bridget_bin: str,
    master_ssh: str | None = DEFAULT_MASTER,
    local_registry: Path | None = None,
    local_db: Path | None = None,
) -> dict[str, Any]:
    reachable, detail = is_local_t3_reachable(runtime_path)
    if not reachable:
        return {"reachable": False, "detail": detail, "handled": 0}

    hb_args = [
        "host-heartbeat",
        "--host-id",
        host_id,
        "--kind",
        "interactive_ui",
        "--machine-id",
        machine_id,
        "--ttl-secs",
        str(ttl_secs),
        "--status",
        "online",
    ]
    for p in projects:
        hb_args.extend(["--project", p])
    _call_registry(hb_args, master_ssh=master_ssh, local_registry=local_registry, local_db=local_db)

    polled = _call_registry(
        ["host-poll", "--host-id", host_id],
        master_ssh=master_ssh,
        local_registry=local_registry,
        local_db=local_db,
    )
    requests = polled.get("requests") or []
    results: list[dict[str, Any]] = []
    for req in requests:
        req_id = str(req["request_id"])
        opened = open_t3_session(
            bridget_bin=bridget_bin,
            cwd=str(req["cwd"]),
            title=str(req["title"]),
            prompt=str(req["initial_prompt"]),
        )
        comp_args = ["host-complete", "--request-id", req_id]
        if opened.get("ok") and opened.get("session_ref"):
            comp_args.extend(["--accepted", "--session-ref", str(opened["session_ref"])])
        else:
            comp_args.extend(["--error", str(opened.get("error") or "open_session_failed")])
        _call_registry(comp_args, master_ssh=master_ssh, local_registry=local_registry, local_db=local_db)
        results.append({"request_id": req_id, **opened})

    return {"reachable": True, "detail": detail, "handled": len(results), "results": results}


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host-id", default=DEFAULT_HOST_ID)
    parser.add_argument("--machine-id", default=DEFAULT_MACHINE_ID)
    parser.add_argument("--project", action="append", default=[])
    parser.add_argument("--ttl-secs", type=int, default=DEFAULT_TTL_SECS)
    parser.add_argument("--poll-secs", type=int, default=DEFAULT_POLL_SECS)
    parser.add_argument("--runtime-path", type=Path, default=DEFAULT_T3_RUNTIME)
    parser.add_argument(
        "--bridget-bin",
        default=shutil.which("bridget") or str(Path.home() / ".local" / "bin" / "bridget"),
    )
    parser.add_argument("--master", default=DEFAULT_MASTER)
    parser.add_argument("--once", action="store_true", help="Executer un seul cycle puis quitter")
    parser.add_argument("--json", action="store_true")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    projects = args.project or DEFAULT_PROJECTS
    if args.once:
        res = run_once(
            host_id=args.host_id,
            machine_id=args.machine_id,
            projects=projects,
            ttl_secs=args.ttl_secs,
            runtime_path=args.runtime_path,
            bridget_bin=args.bridget_bin,
            master_ssh=args.master,
        )
        if args.json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
        else:
            print(f"[session-host-t3] reachable={res['reachable']} detail={res['detail']} handled={res['handled']}")
        return 0

    while True:
        try:
            res = run_once(
                host_id=args.host_id,
                machine_id=args.machine_id,
                projects=projects,
                ttl_secs=args.ttl_secs,
                runtime_path=args.runtime_path,
                bridget_bin=args.bridget_bin,
                master_ssh=args.master,
            )
            if res.get("handled"):
                print(
                    f"[session-host-t3] handled={res['handled']} results={res.get('results')}",
                    flush=True,
                )
        except Exception as exc:
            print(f"[session-host-t3] warn: {exc}", file=sys.stderr, flush=True)
        time.sleep(max(2, int(args.poll_secs)))


if __name__ == "__main__":
    sys.exit(main())
