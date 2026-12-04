#!/usr/bin/env python3
"""Sentinelle proactive 0-jeton des anomalies Bridget sur le serveur maitre.

Lit uniquement la base SQLite Bridget en mode lecture seule et l'espace disque
local. N'invoque aucun modele LLM. Envoie au plus un avis factuel deduplique au
specialiste actif charge de la maintenance de Bridget (resolu dynamiquement dans
le catalogue specialists, sans aucun UUID code en dur).
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
from typing import Any

DEFAULT_DB = Path.home() / ".cache" / "bridget-core" / "bridget.db"
DEFAULT_STATE = Path.home() / ".cache" / "bridget-core" / "incident-sentinel-state.json"
DEFAULT_WINDOW_SECS = 15 * 60
DEFAULT_STUCK_DISPATCH_SECS = 15 * 60
DEFAULT_MAX_STUCK_AGE_SECS = 24 * 3600
DEFAULT_COOLDOWN_SECS = 2 * 3600
DEFAULT_STATE_TTL_SECS = 7 * 24 * 3600
DEFAULT_MIN_REFUSALS = 2
DEFAULT_DISK_WARN_PCT = 85.0
DEFAULT_DISK_CRIT_PCT = 90.0
ACTIVE_BUSY_STATES = {"busy", "working", "running", "in_turn", "streaming"}
CONNECTED_IDLE_STATES = {"connected", "idle", "ready"}
DEFAULT_CROSS_PROJECT_REASON = "Sentinelle proactive de maintenance Bridget autorisee par Francois"
PREPARE_ERROR_MARKERS = (
    "remote_commit_view_prepare:",
    "remote_workspace_prepare:",
    "workspace_prepare_failed",
)


def connect_readonly(db_path: Path) -> sqlite3.Connection:
    resolved = db_path.expanduser().resolve()
    uri = f"file:{resolved}?mode=ro"
    con = sqlite3.connect(uri, uri=True, timeout=5.0)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA query_only = ON")
    return con


def table_exists(con: sqlite3.Connection, table_name: str) -> bool:
    row = con.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        (table_name,),
    ).fetchone()
    return row is not None


def detect_build_id(con: sqlite3.Connection, bridget_bin: str | None = None) -> str:
    if bridget_bin:
        try:
            proc = subprocess.run(
                [bridget_bin, "status", "--json"],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                data = json.loads(proc.stdout)
                bid = str(data.get("build_id") or "").strip()
                if bid:
                    return bid
        except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
            pass
    if table_exists(con, "native_delegations"):
        try:
            row = con.execute(
                "SELECT bridget_build_id FROM native_delegations "
                "WHERE bridget_build_id IS NOT NULL AND bridget_build_id != '' "
                "ORDER BY rowid DESC LIMIT 1"
            ).fetchone()
            if row and row[0]:
                return str(row[0]).strip()
        except sqlite3.Error:
            pass
    return "unknown"


def find_bridget_maintainer(con: sqlite3.Connection) -> dict[str, Any]:
    """Resout dynamiquement l'unique specialiste actif de maintenance Bridget."""
    if not table_exists(con, "specialists"):
        return {"status": "missing_table", "agent_id": None, "candidates": []}

    rows = con.execute("SELECT agent_id, record_json FROM specialists").fetchall()
    matches: list[dict[str, Any]] = []
    for row in rows:
        try:
            rec = json.loads(row["record_json"])
        except (TypeError, json.JSONDecodeError):
            continue
        if rec.get("enabled") is not True:
            continue
        scope = rec.get("scope") or {}
        projects = [str(p).strip().lower() for p in (scope.get("projects") or [])]
        if "bridget" not in projects:
            continue
        if scope.get("transversal") is not True:
            continue
        mandate = str(rec.get("mandate") or "").lower()
        if "maintenance de bridget" not in mandate and "maintenance bridget" not in mandate:
            continue
        matches.append(
            {
                "agent_id": str(row["agent_id"]),
                "projects": projects,
                "transversal": True,
            }
        )

    if len(matches) == 1:
        return {"status": "ok", "agent_id": matches[0]["agent_id"], "candidates": matches}
    if len(matches) == 0:
        return {"status": "not_found", "agent_id": None, "candidates": []}
    return {"status": "ambiguous", "agent_id": None, "candidates": matches}


def _normalize_prepare_signature(error_text: str) -> str:
    text = " ".join(str(error_text or "").strip().split())
    if len(text) > 120:
        text = text[:120]
    return text or "workspace_prepare_failed"


def detect_repeated_refusals(
    con: sqlite3.Connection,
    now: int,
    window_secs: int = DEFAULT_WINDOW_SECS,
    min_count: int = DEFAULT_MIN_REFUSALS,
) -> list[dict[str, Any]]:
    if not table_exists(con, "native_delegation_refusals"):
        return []
    since = now - window_secs
    rows = con.execute(
        "SELECT code, owner, request_id, refused_at "
        "FROM native_delegation_refusals "
        "WHERE refused_at >= ? ORDER BY refused_at DESC",
        (since,),
    ).fetchall()
    grouped: dict[str, dict[str, Any]] = {}
    for row in rows:
        code = str(row["code"] or "unknown").strip()
        bucket = grouped.setdefault(
            code,
            {"count": 0, "owners": set(), "request_ids": [], "last_at": 0},
        )
        bucket["count"] += 1
        bucket["owners"].add(str(row["owner"]))
        if len(bucket["request_ids"]) < 3:
            bucket["request_ids"].append(str(row["request_id"]))
        bucket["last_at"] = max(bucket["last_at"], int(row["refused_at"] or 0))

    anomalies: list[dict[str, Any]] = []
    for code, info in sorted(grouped.items()):
        if info["count"] < min_count:
            continue
        anomalies.append(
            {
                "key": f"refusal:{code}",
                "kind": "repeated_admission_refusal",
                "severity": "info",
                "code": code,
                "count": info["count"],
                "distinct_owners": len(info["owners"]),
                "sample_request_ids": info["request_ids"],
                "window_secs": window_secs,
                "summary": (
                    f"Refus d'admission repete ({code}) : {info['count']} fois "
                    f"en {window_secs // 60} min ({len(info['owners'])} demandeur(s), "
                    f"ex. {', '.join(info['request_ids'])})."
                ),
            }
        )
    return anomalies


def detect_prepare_failures(
    con: sqlite3.Connection,
    now: int,
    window_secs: int = DEFAULT_WINDOW_SECS,
) -> list[dict[str, Any]]:
    if not table_exists(con, "native_delegations"):
        return []
    since = now - window_secs
    rows = con.execute(
        "SELECT task_id, request_id, payload FROM native_delegations "
        "ORDER BY rowid DESC LIMIT 250"
    ).fetchall()
    grouped: dict[str, dict[str, Any]] = {}
    for row in rows:
        try:
            payload = json.loads(row["payload"])
        except (TypeError, json.JSONDecodeError):
            continue
        updated_at = int(payload.get("updated_at") or payload.get("created_at") or 0)
        if updated_at < since:
            continue
        error_text = str(payload.get("error") or "")
        if not any(marker in error_text for marker in PREPARE_ERROR_MARKERS):
            continue
        sig = _normalize_prepare_signature(error_text)
        state = str(payload.get("state") or "")
        bucket = grouped.setdefault(
            sig,
            {"count": 0, "stuck_queued": 0, "task_ids": [], "request_ids": []},
        )
        bucket["count"] += 1
        if state == "queued":
            bucket["stuck_queued"] += 1
        if len(bucket["task_ids"]) < 3:
            bucket["task_ids"].append(str(row["task_id"]))
        if len(bucket["request_ids"]) < 3:
            bucket["request_ids"].append(str(row["request_id"]))

    anomalies: list[dict[str, Any]] = []
    for sig, info in sorted(grouped.items()):
        severity = "urgent" if info["stuck_queued"] > 0 else "info"
        stuck_note = (
            f" ATTENTION: {info['stuck_queued']} tache(s) restee(s) en etat queued."
            if info["stuck_queued"] > 0
            else ""
        )
        anomalies.append(
            {
                "key": f"prepare:{sig}",
                "kind": "workspace_prepare_failed",
                "severity": severity,
                "signature": sig,
                "count": info["count"],
                "stuck_queued": info["stuck_queued"],
                "sample_task_ids": info["task_ids"],
                "sample_request_ids": info["request_ids"],
                "summary": (
                    f"Echec de preparation avant demarrage ({sig}) : "
                    f"{info['count']} tache(s) en {window_secs // 60} min "
                    f"(ex. {', '.join(info['task_ids'])}).{stuck_note}"
                ),
            }
        )
    return anomalies


def detect_stuck_dispatching(
    con: sqlite3.Connection,
    now: int,
    stuck_secs: int = DEFAULT_STUCK_DISPATCH_SECS,
    max_age_secs: int = DEFAULT_MAX_STUCK_AGE_SECS,
) -> list[dict[str, Any]]:
    """Detecte les livraisons bloquees en dispatching vers un agent connecte non occupe."""
    if not (
        table_exists(con, "send_deliveries")
        and table_exists(con, "idempotency_records")
        and table_exists(con, "agent_tracking")
    ):
        return []

    cutoff = now - stuck_secs
    oldest = now - max_age_secs
    rows = con.execute(
        """
        SELECT
            d.delivery_id,
            d.recipient_agent,
            d.turn_gate,
            i.issued_at,
            a.snapshot
        FROM send_deliveries d
        JOIN idempotency_records i
          ON i.issuer_scope = d.issuer_scope
         AND i.operation_kind = d.operation_kind
         AND i.idempotency_key = d.idempotency_key
        LEFT JOIN agent_tracking a
          ON a.agent_id = d.recipient_agent
        WHERE d.phase = 'dispatching'
          AND d.expires_at > ?
          AND i.issued_at <= ?
          AND i.issued_at >= ?
        ORDER BY i.issued_at ASC
        """,
        (now, cutoff, oldest),
    ).fetchall()

    grouped: dict[str, dict[str, Any]] = {}
    for row in rows:
        agent_state = "unknown"
        display_name = str(row["recipient_agent"])
        if row["snapshot"]:
            try:
                snap = json.loads(row["snapshot"])
                agent_state = str(snap.get("state") or "unknown").strip().lower()
                if snap.get("display_name"):
                    display_name = str(snap["display_name"])
            except (TypeError, json.JSONDecodeError):
                pass

        # Evite deux faux positifs :
        # 1. un agent en long tour continu (busy) garde ses messages en dispatching
        #    jusqu'a la fin du tour ;
        # 2. un ancien agent deconnecte ou disparu (unknown/stopped) n'est pas un
        #    blocage de remise sur agent actif.
        if agent_state in ACTIVE_BUSY_STATES or agent_state not in CONNECTED_IDLE_STATES:
            continue

        recipient = str(row["recipient_agent"])
        age_secs = max(0, now - int(row["issued_at"]))
        bucket = grouped.setdefault(
            recipient,
            {
                "display_name": display_name,
                "agent_state": agent_state,
                "count": 0,
                "max_age_secs": 0,
                "delivery_ids": [],
            },
        )
        bucket["count"] += 1
        bucket["max_age_secs"] = max(bucket["max_age_secs"], age_secs)
        if len(bucket["delivery_ids"]) < 3:
            bucket["delivery_ids"].append(str(row["delivery_id"]))

    anomalies: list[dict[str, Any]] = []
    for recipient, info in sorted(grouped.items()):
        age_min = info["max_age_secs"] // 60
        anomalies.append(
            {
                "key": f"stuck_dispatching:{recipient}",
                "kind": "stuck_dispatching",
                "severity": "info",
                "recipient_agent": recipient,
                "display_name": info["display_name"],
                "agent_state": info["agent_state"],
                "count": info["count"],
                "max_age_secs": info["max_age_secs"],
                "sample_delivery_ids": info["delivery_ids"],
                "summary": (
                    f"Livraison bloquee en dispatching vers {info['display_name']} "
                    f"({recipient}, etat={info['agent_state']}) : {info['count']} message(s), "
                    f"age max {age_min} min (ex. {', '.join(info['delivery_ids'])})."
                ),
            }
        )
    return anomalies


def detect_disk_pressure(
    paths: list[Path],
    warn_pct: float = DEFAULT_DISK_WARN_PCT,
    crit_pct: float = DEFAULT_DISK_CRIT_PCT,
) -> list[dict[str, Any]]:
    anomalies: list[dict[str, Any]] = []
    seen_devs: set[int] = set()
    for path in paths:
        target = path.expanduser()
        if not target.exists():
            continue
        try:
            dev = os.stat(target).st_dev
        except OSError:
            continue
        if dev in seen_devs:
            continue
        seen_devs.add(dev)
        usage = shutil.disk_usage(target)
        if usage.total <= 0:
            continue
        used_pct = round((usage.used / usage.total) * 100.0, 1)
        free_gib = round(usage.free / (1024 ** 3), 2)
        if used_pct < warn_pct:
            continue
        tier = int(used_pct // 5) * 5
        severity = "urgent" if used_pct >= crit_pct else "info"
        anomalies.append(
            {
                "key": f"disk:{target}:{tier}",
                "kind": "disk_pressure",
                "severity": severity,
                "path": str(target),
                "used_pct": used_pct,
                "free_gib": free_gib,
                "summary": (
                    f"Pression disque sur {target} : {used_pct}% utilise "
                    f"({free_gib} Gio libres)."
                ),
            }
        )
    return anomalies


def load_state(state_path: Path) -> dict[str, Any]:
    if not state_path.exists():
        return {"sent": {}}
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("sent"), dict):
            return data
    except (OSError, json.JSONDecodeError):
        pass
    return {"sent": {}}


def save_state_atomic(state_path: Path, state: dict[str, Any], now: int) -> None:
    sent = state.get("sent") or {}
    pruned = {
        k: v
        for k, v in sent.items()
        if isinstance(v, (int, float)) and (now - int(v)) <= DEFAULT_STATE_TTL_SECS
    }
    payload = json.dumps({"sent": pruned, "updated_at": now}, ensure_ascii=False, indent=2) + "\n"
    state_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".incident-sentinel-", dir=state_path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            os.fchmod(handle.fileno(), 0o600)
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, state_path)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)


def filter_by_cooldown(
    anomalies: list[dict[str, Any]],
    build_id: str,
    state: dict[str, Any],
    now: int,
    cooldown_secs: int = DEFAULT_COOLDOWN_SECS,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    sent = state.get("sent") or {}
    fresh: list[dict[str, Any]] = []
    suppressed: list[dict[str, Any]] = []
    for item in anomalies:
        dedup_key = f"{item['key']}@{build_id}"
        last_sent = sent.get(dedup_key)
        item_copy = dict(item, dedup_key=dedup_key)
        if isinstance(last_sent, (int, float)) and (now - int(last_sent)) < cooldown_secs:
            suppressed.append(item_copy)
        else:
            fresh.append(item_copy)
    return fresh, suppressed


def format_digest_message(
    anomalies: list[dict[str, Any]],
    build_id: str,
    host: str,
    now: int,
) -> str:
    ts = datetime.fromtimestamp(now, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    lines = [
        f"Sentinelle proactive Bridget (0 jeton LLM) sur {host} :",
        f"- Build actif : {build_id}",
        f"- Heure UTC : {ts}",
        f"- Anomalies detectees : {len(anomalies)}",
    ]
    for item in anomalies:
        lines.append(f"- [{item['severity']}] {item['summary']}")
    lines.append(
        "Action : verifier la cause racine avant tout rejeu ; "
        "cet avis est deduplique par (anomalie, build_id) avec fenetre de refroidissement."
    )
    return "\n".join(lines)


def send_alert(
    bridget_bin: str,
    maintainer_id: str,
    message: str,
    intent: str,
    project_root: Path | None = None,
    cross_project_reason: str = DEFAULT_CROSS_PROJECT_REASON,
) -> dict[str, Any]:
    cmd = [
        bridget_bin,
        "send",
        "--to",
        maintainer_id,
        "--intent",
        intent,
        "--cross-project-reason",
        cross_project_reason,
    ]
    if project_root and project_root.exists():
        cmd.extend(["--project-root", str(project_root)])
    cmd.extend(["--", message])
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    return {
        "ok": proc.returncode == 0,
        "returncode": proc.returncode,
        "intent": intent,
        "stdout": proc.stdout.strip()[:400],
        "stderr": proc.stderr.strip()[:400],
    }


def run_sentinel(
    db_path: Path,
    state_path: Path,
    bridget_bin: str,
    now: int | None = None,
    window_secs: int = DEFAULT_WINDOW_SECS,
    stuck_secs: int = DEFAULT_STUCK_DISPATCH_SECS,
    cooldown_secs: int = DEFAULT_COOLDOWN_SECS,
    min_refusals: int = DEFAULT_MIN_REFUSALS,
    disk_warn_pct: float = DEFAULT_DISK_WARN_PCT,
    disk_crit_pct: float = DEFAULT_DISK_CRIT_PCT,
    disk_paths: list[Path] | None = None,
    send: bool = False,
    allow_queue_urgent: bool = True,
    project_root: Path | None = None,
    host: str | None = None,
) -> dict[str, Any]:
    now_ts = int(time.time()) if now is None else int(now)
    host_name = host or os.uname().nodename
    con = connect_readonly(db_path)
    try:
        build_id = detect_build_id(con, bridget_bin=bridget_bin)
        maintainer = find_bridget_maintainer(con)
        anomalies: list[dict[str, Any]] = []
        anomalies.extend(detect_repeated_refusals(con, now_ts, window_secs=window_secs, min_count=min_refusals))
        anomalies.extend(detect_prepare_failures(con, now_ts, window_secs=window_secs))
        anomalies.extend(detect_stuck_dispatching(con, now_ts, stuck_secs=stuck_secs))
    finally:
        con.close()

    check_paths = disk_paths if disk_paths is not None else [Path("/"), db_path.expanduser().parent]
    anomalies.extend(detect_disk_pressure(check_paths, warn_pct=disk_warn_pct, crit_pct=disk_crit_pct))

    state = load_state(state_path)
    fresh, suppressed = filter_by_cooldown(
        anomalies,
        build_id=build_id,
        state=state,
        now=now_ts,
        cooldown_secs=cooldown_secs,
    )

    report: dict[str, Any] = {
        "host": host_name,
        "now": now_ts,
        "build_id": build_id,
        "maintainer": maintainer,
        "detected_count": len(anomalies),
        "fresh_count": len(fresh),
        "suppressed_count": len(suppressed),
        "fresh": fresh,
        "suppressed": suppressed,
        "delivery": None,
    }

    if not fresh:
        return report

    has_urgent = any(item.get("severity") == "urgent" for item in fresh)
    intent = "queue" if (has_urgent and allow_queue_urgent) else "information"
    message = format_digest_message(fresh, build_id=build_id, host=host_name, now=now_ts)
    report["planned_intent"] = intent
    report["message"] = message

    if not send:
        return report

    if maintainer.get("status") != "ok" or not maintainer.get("agent_id"):
        report["delivery"] = {
            "ok": False,
            "skipped": True,
            "reason": f"maintainer_{maintainer.get('status')}",
        }
        return report

    delivery = send_alert(
        bridget_bin=bridget_bin,
        maintainer_id=str(maintainer["agent_id"]),
        message=message,
        intent=intent,
        project_root=project_root,
    )
    report["delivery"] = delivery
    if delivery.get("ok"):
        sent_map = state.setdefault("sent", {})
        for item in fresh:
            sent_map[item["dedup_key"]] = now_ts
        save_state_atomic(state_path, state, now_ts)
    return report


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB, help="Chemin de bridget.db (lecture seule)")
    parser.add_argument("--state", type=Path, default=DEFAULT_STATE, help="Fichier d'etat de deduplication")
    parser.add_argument(
        "--bridget-bin",
        default=shutil.which("bridget") or str(Path.home() / ".local" / "bin" / "bridget"),
        help="Binaire bridget local",
    )
    parser.add_argument("--project-root", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--window-secs", type=int, default=DEFAULT_WINDOW_SECS)
    parser.add_argument("--stuck-secs", type=int, default=DEFAULT_STUCK_DISPATCH_SECS)
    parser.add_argument("--cooldown-secs", type=int, default=DEFAULT_COOLDOWN_SECS)
    parser.add_argument("--min-refusals", type=int, default=DEFAULT_MIN_REFUSALS)
    parser.add_argument("--disk-warn-pct", type=float, default=DEFAULT_DISK_WARN_PCT)
    parser.add_argument("--disk-crit-pct", type=float, default=DEFAULT_DISK_CRIT_PCT)
    parser.add_argument("--now", type=int, default=None, help="Horodatage Unix optionnel (tests)")
    parser.add_argument("--send", action="store_true", help="Envoyer l'alerte dedupliquee au mainteneur")
    parser.add_argument("--dry-run", action="store_true", help="Analyser sans rien envoyer ni ecrire")
    parser.add_argument("--no-queue-urgent", action="store_true", help="Forcer intent=information meme sur urgence")
    parser.add_argument("--json", action="store_true", help="Sortie JSON")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    do_send = bool(args.send and not args.dry_run)
    report = run_sentinel(
        db_path=args.db,
        state_path=args.state,
        bridget_bin=args.bridget_bin,
        now=args.now,
        window_secs=args.window_secs,
        stuck_secs=args.stuck_secs,
        cooldown_secs=args.cooldown_secs,
        min_refusals=args.min_refusals,
        disk_warn_pct=args.disk_warn_pct,
        disk_crit_pct=args.disk_crit_pct,
        send=do_send,
        allow_queue_urgent=not args.no_queue_urgent,
        project_root=args.project_root,
    )
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(
            f"[incident-sentinel] host={report['host']} build={report['build_id']} "
            f"detected={report['detected_count']} fresh={report['fresh_count']} "
            f"suppressed={report['suppressed_count']} maintainer={report['maintainer']['status']}"
        )
        for item in report["fresh"]:
            print(f"  - [{item['severity']}] {item['summary']}")
        if report.get("delivery"):
            print(f"  delivery={report['delivery']}")
    delivery = report.get("delivery")
    if isinstance(delivery, dict) and not delivery.get("ok") and not delivery.get("skipped"):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
