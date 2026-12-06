#!/usr/bin/env python3
"""Moteur de reveil et demarrage automatique borne du mainteneur Bridget.

Architecture decouplee (0 couplage vers une interface graphique precise) :
1. Si le mainteneur Bridget resolu dans specialists est connecte, envoie
   un unique reveil via `bridget send --intent queue`.
2. Si le mainteneur est absent/eteint, verifie les coupe-circuits du registre
   d'incidents (pause globale, plafond de 2 demarrages auto/heure, blocage
   anti-recursion).
3. Consulte d'abord les hebergeurs de session interactifs connectes
   (`session_hosts`, contrat generique) et leur confie l'ouverture d'un fil
   si un hebergeur vivant accepte le projet `bridget`.
4. En l'absence d'hebergeur interactif (nuit, interface fermee) ou en cas
   d'echec/expiration, bascule automatiquement sur le lanceur headless natif
   Bridget.
5. Si le demarrage echoue, enregistre `maintainer_autostart_failed` avec
   drapeau anti-recursion et escalade humaine (zero boucle infinie).
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import sqlite3
import subprocess
import time
from typing import Any

ONLINE_AGENT_STATES = {"connected", "busy", "working", "running", "idle", "ready", "in_turn", "streaming"}
DEFAULT_CROSS_PROJECT_REASON = "Sentinelle proactive de maintenance Bridget autorisee par Francois"


def _load_registry_module():
    path = Path(__file__).resolve().parent / "incident-registry.py"
    spec = importlib.util.spec_from_file_location("bridget_incident_registry", path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _fetch_live_agent_state(bridget_bin: str | None, agent_id: str) -> str | None:
    """Interroge l'etat live d'un agent dans bridget-core (0 jeton LLM)."""
    if not bridget_bin:
        return None
    try:
        proc = subprocess.run(
            [bridget_bin, "agents", "--json", "--global"],
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0 or not proc.stdout.strip():
        return None
    try:
        payload = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return None
    agents = payload if isinstance(payload, list) else payload.get("agents") if isinstance(payload, dict) else None
    if not isinstance(agents, list):
        return None
    for item in agents:
        if isinstance(item, dict) and str(item.get("agent_id") or "").strip() == agent_id:
            return str(item.get("state") or "unknown").strip().lower()
    return "unobserved"


def is_maintainer_online(
    bridget_con: sqlite3.Connection,
    maintainer_id: str,
    live_agents: dict[str, dict[str, str]] | None = None,
    bridget_bin: str | None = None,
) -> tuple[bool, str]:
    if live_agents is not None:
        entry = live_agents.get(maintainer_id)
        state = str(entry.get("state") or "unobserved").strip().lower() if entry else "unobserved"
        return (state in ONLINE_AGENT_STATES), state
    live_state = _fetch_live_agent_state(bridget_bin, maintainer_id)
    if live_state is not None:
        return (live_state in ONLINE_AGENT_STATES), live_state
    row = bridget_con.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_tracking'"
    ).fetchone()
    if row is None:
        return False, "missing_agent_tracking"
    tr = bridget_con.execute(
        "SELECT snapshot FROM agent_tracking WHERE agent_id = ?",
        (maintainer_id,),
    ).fetchone()
    if tr is None or not tr["snapshot"]:
        return False, "offline"
    try:
        snap = json.loads(tr["snapshot"])
    except (TypeError, json.JSONDecodeError):
        return False, "unreadable_snapshot"
    state = str(snap.get("state") or "offline").strip().lower()
    return (state in ONLINE_AGENT_STATES), state


def send_queue_wake(
    bridget_bin: str,
    maintainer_id: str,
    message: str,
    project_root: Path | None = None,
    cross_project_reason: str = DEFAULT_CROSS_PROJECT_REASON,
) -> dict[str, Any]:
    cmd = [
        bridget_bin,
        "send",
        "--to",
        maintainer_id,
        "--intent",
        "queue",
        "--cross-project-reason",
        cross_project_reason,
    ]
    if project_root and project_root.exists():
        cmd.extend(["--project-root", str(project_root)])
    cmd.extend(["--", message])
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=20, check=False)
    return {
        "ok": proc.returncode == 0,
        "returncode": proc.returncode,
        "intent": "queue",
        "stdout": proc.stdout.strip()[:400],
        "stderr": proc.stderr.strip()[:400],
    }


def launch_headless_maintainer(
    bridget_bin: str,
    project_root: Path,
    incident_ids: list[str],
    prompt: str,
    request_id: str,
) -> dict[str, Any]:
    """Repli natif Bridget sans interface graphique : delegation native bornee."""
    cmd = [
        bridget_bin,
        "auto-delegate",
        "--request-id",
        request_id,
        "--cwd",
        str(project_root),
        "--posture",
        "development",
        "--task",
        prompt,
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30, check=False)
    except (OSError, subprocess.SubprocessError) as exc:
        return {"ok": False, "error": str(exc), "incident_ids": incident_ids}
    return {
        "ok": proc.returncode == 0,
        "returncode": proc.returncode,
        "session_ref": request_id if proc.returncode == 0 else None,
        "stdout": proc.stdout.strip()[:400],
        "stderr": proc.stderr.strip()[:400],
    }


def wake_or_autostart(
    *,
    reg_con: sqlite3.Connection,
    bridget_con: sqlite3.Connection,
    bridget_bin: str,
    maintainer_id: str,
    incident_records: list[dict[str, Any]],
    message: str,
    build_id: str,
    project_root: Path,
    interactive_cwd: str = "/Users/moi/Nextcloud/10.Scripts/64.bridget",
    allow_autostart: bool = True,
    host_wait_secs: int = 18,
    poll_interval_secs: float = 1.0,
    now: int | None = None,
    live_agents: dict[str, dict[str, str]] | None = None,
) -> dict[str, Any]:
    reg = _load_registry_module()
    ts = int(time.time()) if now is None else int(now)
    inc_ids = [str(r["incident_id"]) for r in incident_records]
    primary_inc = inc_ids[0] if inc_ids else None
    primary_sig = str(incident_records[0]["signature"]) if incident_records else ""
    primary_title = str(incident_records[0]["title"]) if incident_records else "Maintenance Bridget"

    # 1. Mainteneur deja en ligne -> simple reveil par queue (0 demarrage)
    online, agent_state = is_maintainer_online(
        bridget_con,
        maintainer_id,
        live_agents=live_agents,
        bridget_bin=bridget_bin,
    )
    if online:
        delivery = send_queue_wake(
            bridget_bin=bridget_bin,
            maintainer_id=maintainer_id,
            message=message,
            project_root=project_root,
        )
        if delivery.get("ok"):
            for inc_id in inc_ids:
                reg.mark_woken(reg_con, inc_id, now=ts)
        return {
            "ok": bool(delivery.get("ok")),
            "mode": "direct_queue",
            "maintainer_state": agent_state,
            "delivery": delivery,
        }

    # 2. Mainteneur absent -> verifier si le demarrage auto est autorise
    if not allow_autostart:
        return {
            "ok": False,
            "mode": "maintainer_offline_no_autostart",
            "maintainer_state": agent_state,
        }

    gate = reg.can_autostart(reg_con, signature=primary_sig, now=ts)
    if not gate.get("allowed"):
        reg.record_autostart(
            reg_con,
            mode="blocked",
            incident_id=primary_inc,
            specialist_agent_id=maintainer_id,
            reason=str(gate.get("reason") or "blocked"),
            now=ts,
        )
        return {
            "ok": False,
            "mode": "autostart_blocked",
            "maintainer_state": agent_state,
            "gate": gate,
        }

    # 3. Preferer un hebergeur de session interactif vivant (contrat generique session_host)
    live_hosts = reg.list_live_hosts(reg_con, project_id="bridget", now=ts)
    host_errors: list[dict[str, Any]] = []
    for host in live_hosts:
        host_id = str(host["host_id"])
        req = reg.create_open_request(
            reg_con,
            host_id=host_id,
            project_id="bridget",
            cwd=interactive_cwd,
            title=f"Maintenance Bridget : {primary_title[:90]}",
            initial_prompt=message,
            incident_id=primary_inc,
            specialist_agent_id=maintainer_id,
            ttl_secs=max(5, host_wait_secs),
            now=ts,
        )
        req_id = str(req["request_id"])
        deadline = time.monotonic() + max(0.0, float(host_wait_secs))
        final_req = req
        while True:
            cur_now = ts if now is not None else int(time.time())
            polled = reg.get_open_request(reg_con, req_id, now=cur_now)
            if polled is not None:
                final_req = polled
                if polled["status"] in ("accepted", "failed", "expired"):
                    break
            if time.monotonic() >= deadline:
                break
            time.sleep(min(poll_interval_secs, max(0.05, deadline - time.monotonic())))

        if final_req["status"] == "accepted":
            reg.record_autostart(
                reg_con,
                mode="session_host",
                incident_id=primary_inc,
                specialist_agent_id=maintainer_id,
                host_id=host_id,
                session_ref=final_req.get("session_ref"),
                reason="interactive_session_host_accepted",
                now=ts,
            )
            for inc_id in inc_ids:
                reg.mark_woken(reg_con, inc_id, now=ts)
            return {
                "ok": True,
                "mode": "session_host",
                "host_id": host_id,
                "session_ref": final_req.get("session_ref"),
                "request_id": req_id,
            }
        host_errors.append(
            {
                "host_id": host_id,
                "status": final_req.get("status"),
                "error": final_req.get("error"),
            }
        )

    # 4. Repli automatique headless natif Bridget (0 dependance UI)
    req_key = f"autostart-maint-{ts}-{primary_inc or 'batch'}"
    headless = launch_headless_maintainer(
        bridget_bin=bridget_bin,
        project_root=project_root,
        incident_ids=inc_ids,
        prompt=message,
        request_id=req_key,
    )
    if headless.get("ok"):
        reg.record_autostart(
            reg_con,
            mode="headless",
            incident_id=primary_inc,
            specialist_agent_id=maintainer_id,
            session_ref=headless.get("session_ref"),
            reason="fallback_native_headless",
            now=ts,
        )
        for inc_id in inc_ids:
            reg.mark_woken(reg_con, inc_id, now=ts)
        return {
            "ok": True,
            "mode": "headless",
            "session_ref": headless.get("session_ref"),
            "host_errors": host_errors,
            "headless": headless,
        }

    # 5. Echec total : enregistrer l'echec + anti-recursion + escalade humaine
    err_reason = str(headless.get("stderr") or headless.get("error") or "headless_launch_failed")[:240]
    reg.record_autostart(
        reg_con,
        mode="failed",
        incident_id=primary_inc,
        specialist_agent_id=maintainer_id,
        reason=err_reason,
        now=ts,
    )
    reg.report_incident(
        reg_con,
        signature="maintainer_autostart_failed",
        build_id=build_id,
        title="Echec du demarrage automatique du mainteneur Bridget",
        summary=f"Impossible de demarrer le mainteneur (host_errors={host_errors}, headless={err_reason}).",
        severity="urgent",
        reporter="incident-sentinel",
        references=inc_ids,
        now=ts,
    )
    return {
        "ok": False,
        "mode": "failed_escalated_human",
        "host_errors": host_errors,
        "headless": headless,
    }
