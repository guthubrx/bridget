#!/usr/bin/env python3
"""Registre partage d'incidents, coupe-circuits et contrat session_host (0 jeton LLM).

Stocke l'etat partage des incidents Bridget dans une base SQLite dediee
(~/.cache/bridget-core/incidents.db, WAL, 0600), sans modifier le schema de
bridget.db afin de preserver la compatibilite de tous les rollbacks.

Machine a etats stricte par couple (signature, build_id) :
  open -> in_progress (avec bail de 2 h) -> fixed_on_main -> resolved
                                        \\-> dismissed (faux positif documente)

Regles anti-spam et coupe-circuits :
- Seul le premier passage en open (ou une expiration de bail unique, ou une
  regression sur un nouveau build_id) retourne should_wake=True.
- Des qu'un incident est in_progress, fixed_on_main, resolved ou dismissed,
  les nouveaux signalements incrementent occurrences et enregistrent le
  demandeur dans reporters, mais retournent should_wake=False (zero spam).
- Plafond strict de demarrages automatiques (2 par heure par defaut), pause
  globale, et blocage anti-recursion si l'incident touche le demarrage du
  mainteneur lui-meme.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time
from typing import Any
import uuid

DEFAULT_INCIDENTS_DB = Path.home() / ".cache" / "bridget-core" / "incidents.db"
DEFAULT_LEASE_SECS = 2 * 3600
DEFAULT_MAX_AUTOSTART_PER_HOUR = 2
DEFAULT_HOST_TTL_SECS = 45
DEFAULT_OPEN_REQUEST_TTL_SECS = 20
SELF_RECURSION_PREFIXES = (
    "maintainer_autostart",
    "incident_sentinel",
    "session_host_loop",
)

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS incidents (
    incident_id TEXT PRIMARY KEY,
    signature TEXT NOT NULL,
    build_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open','in_progress','fixed_on_main','resolved','dismissed')),
    severity TEXT NOT NULL CHECK (severity IN ('info','blocking','urgent')),
    is_regression INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    owner_agent TEXT,
    lease_expires_at INTEGER,
    lease_expired_count INTEGER NOT NULL DEFAULT 0,
    fix_commit TEXT,
    resolved_build_id TEXT,
    resolution_note TEXT,
    occurrences INTEGER NOT NULL DEFAULT 1,
    reporters_json TEXT NOT NULL DEFAULT '[]',
    references_json TEXT NOT NULL DEFAULT '[]',
    wake_count INTEGER NOT NULL DEFAULT 0,
    last_wake_at INTEGER,
    escalated_human INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(signature, build_id)
);
CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_incidents_signature ON incidents(signature, created_at DESC);

CREATE TABLE IF NOT EXISTS incident_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS autostart_events (
    event_id TEXT PRIMARY KEY,
    incident_id TEXT,
    specialist_agent_id TEXT,
    mode TEXT NOT NULL,
    host_id TEXT,
    session_ref TEXT,
    reason TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_autostart_created ON autostart_events(created_at DESC);

CREATE TABLE IF NOT EXISTS session_hosts (
    host_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    machine_id TEXT NOT NULL,
    projects_json TEXT NOT NULL DEFAULT '["*"]',
    capabilities_json TEXT NOT NULL DEFAULT '{}',
    heartbeat_at INTEGER NOT NULL,
    ttl_secs INTEGER NOT NULL DEFAULT 45,
    status TEXT NOT NULL DEFAULT 'online'
);

CREATE TABLE IF NOT EXISTS session_open_requests (
    request_id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL,
    incident_id TEXT,
    specialist_agent_id TEXT,
    project_id TEXT NOT NULL,
    cwd TEXT NOT NULL,
    title TEXT NOT NULL,
    initial_prompt TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','accepted','failed','expired')),
    session_ref TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_open_host ON session_open_requests(host_id, status, expires_at);
"""


def connect_db(db_path: Path = DEFAULT_INCIDENTS_DB) -> sqlite3.Connection:
    resolved = db_path.expanduser()
    resolved.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(resolved), timeout=5.0)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode = WAL")
    con.execute("PRAGMA journal_size_limit = 16777216")
    con.execute("PRAGMA busy_timeout = 5000")
    con.executescript(SCHEMA_SQL)
    try:
        os.chmod(resolved, 0o600)
    except OSError:
        pass
    return con


def _get_meta(con: sqlite3.Connection, key: str, default: str) -> str:
    row = con.execute("SELECT value FROM incident_meta WHERE key = ?", (key,)).fetchone()
    return str(row["value"]) if row else default


def _set_meta(con: sqlite3.Connection, key: str, value: str, now: int) -> None:
    con.execute(
        "INSERT INTO incident_meta(key, value, updated_at) VALUES (?, ?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        (key, value, now),
    )


def _is_self_recursion(signature: str) -> bool:
    sig = str(signature or "").strip().lower()
    return any(sig.startswith(prefix) for prefix in SELF_RECURSION_PREFIXES)


def _merge_unique(existing_json: str, items: list[str], limit: int = 20) -> list[str]:
    try:
        current = json.loads(existing_json or "[]")
        if not isinstance(current, list):
            current = []
    except json.JSONDecodeError:
        current = []
    seen = {str(x) for x in current if x}
    merged = [str(x) for x in current if x]
    for item in items:
        clean = str(item or "").strip()
        if clean and clean not in seen:
            merged.append(clean)
            seen.add(clean)
            if len(merged) >= limit:
                break
    return merged[:limit]


def _row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
    d = dict(row)
    try:
        d["reporters"] = json.loads(d.pop("reporters_json", "[]"))
    except json.JSONDecodeError:
        d["reporters"] = []
    try:
        d["references"] = json.loads(d.pop("references_json", "[]"))
    except json.JSONDecodeError:
        d["references"] = []
    d["is_regression"] = bool(d.get("is_regression"))
    d["escalated_human"] = bool(d.get("escalated_human"))
    return d


def is_paused(con: sqlite3.Connection) -> tuple[bool, str]:
    paused = _get_meta(con, "paused", "0") == "1"
    reason = _get_meta(con, "pause_reason", "")
    return paused, reason


def set_paused(con: sqlite3.Connection, paused: bool, reason: str = "", now: int | None = None) -> dict[str, Any]:
    ts = int(time.time()) if now is None else int(now)
    with con:
        _set_meta(con, "paused", "1" if paused else "0", ts)
        _set_meta(con, "pause_reason", reason.strip()[:240], ts)
    return {"paused": paused, "pause_reason": reason.strip()[:240], "updated_at": ts}


def report_incident(
    con: sqlite3.Connection,
    *,
    signature: str,
    build_id: str,
    title: str,
    summary: str,
    severity: str = "info",
    reporter: str | None = None,
    references: list[str] | None = None,
    now: int | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else int(now)
    sig = str(signature).strip()[:160]
    bid = str(build_id or "unknown").strip()[:64]
    sev = severity if severity in ("info", "blocking", "urgent") else "info"
    refs = list(references or [])
    reporters_in = [reporter] if reporter else []

    paused, pause_reason = is_paused(con)
    self_rec = _is_self_recursion(sig)

    with con:
        row = con.execute(
            "SELECT * FROM incidents WHERE signature = ? AND build_id = ?",
            (sig, bid),
        ).fetchone()

        # Une signature liee a un evenement unique immuable (ex. silent_report:<msg_id>)
        # deja traitee sur un build anterieur ne constitue jamais une regression sur un
        # nouveau build : c'est exactement le meme message historique encore present dans ledger.
        if row is None and sig.startswith("silent_report:"):
            existing_event = con.execute(
                "SELECT * FROM incidents WHERE signature = ? ORDER BY updated_at DESC LIMIT 1",
                (sig,),
            ).fetchone()
            if existing_event is not None:
                return {
                    "action": "suppressed_historical_event",
                    "should_wake": False,
                    "reason": f"already_{existing_event['status']}_on_prior_build",
                    "incident": _row_to_dict(existing_event),
                }

        # Pression disque a palier constant (disk:<mount>:<tier>) : l'occupation disque
        # d'un serveur depend avant tout des donnees projets de l'hote et non du binaire
        # Bridget. Si ce meme palier de 5 % a deja ete traite (resolved ou dismissed) au
        # cours des dernieres 24 h sur un build precedent, un nouveau deploiement Bridget
        # ne doit pas rouvrir une fausse regression logicielle. Tout franchissement du
        # palier superieur (+5 %, ex. disk:/:95) porte une nouvelle signature et reveille
        # immediatement le mainteneur.
        if row is None and sig.startswith("disk:"):
            recent_disk = con.execute(
                "SELECT * FROM incidents "
                "WHERE signature = ? AND build_id != ? AND status IN ('resolved', 'dismissed') "
                "AND updated_at >= ? "
                "ORDER BY updated_at DESC LIMIT 1",
                (sig, bid, ts - 24 * 3600),
            ).fetchone()
            if recent_disk is not None:
                return {
                    "action": "suppressed_host_disk_cooldown",
                    "should_wake": False,
                    "reason": f"disk_tier_already_{recent_disk['status']}_within_24h",
                    "incident": _row_to_dict(recent_disk),
                }

        # Si cette signature est deja activement prise en charge (in_progress avec bail
        # encore valide) sur un build anterieur, le deploiement d'un nouveau build sans
        # lien (ex. pression disque toujours en attente d'arbitrage humain) ne doit pas
        # ouvrir un second incident ni reveiller a nouveau le mainteneur.
        # Un seuil disque attend souvent un arbitrage pendant des jours : son suivi reste
        # valable une semaine, même après la fin du bail de deux heures.
        disk_followup_since = ts - 7 * 24 * 3600 if sig.startswith("disk:") else ts + 1
        if row is None:
            active_prior = con.execute(
                "SELECT * FROM incidents "
                "WHERE signature = ? AND build_id != ? AND status = 'in_progress' "
                "AND (lease_expires_at IS NULL OR lease_expires_at > ? OR created_at >= ?) "
                "ORDER BY updated_at DESC LIMIT 1",
                (sig, bid, ts, disk_followup_since),
            ).fetchone()
            if active_prior is not None:
                prior_id = str(active_prior["incident_id"])
                merged_reporters = _merge_unique(active_prior["reporters_json"], reporters_in)
                merged_refs = _merge_unique(active_prior["references_json"], refs, limit=10)
                con.execute(
                    "UPDATE incidents SET occurrences = occurrences + 1, summary = ?, "
                    "reporters_json = ?, references_json = ?, updated_at = ? WHERE incident_id = ?",
                    (
                        str(summary).strip()[:1000],
                        json.dumps(merged_reporters, ensure_ascii=False),
                        json.dumps(merged_refs, ensure_ascii=False),
                        ts,
                        prior_id,
                    ),
                )
                updated = con.execute("SELECT * FROM incidents WHERE incident_id = ?", (prior_id,)).fetchone()
                return {
                    "action": "suppressed_active_lease_prior_build",
                    "should_wake": False,
                    "reason": "already_in_progress_on_prior_build",
                    "incident": _row_to_dict(updated),
                }

        if row is None:
            prior = con.execute(
                "SELECT incident_id, build_id, status FROM incidents "
                "WHERE signature = ? AND build_id != ? AND status IN ('fixed_on_main', 'resolved') "
                "ORDER BY updated_at DESC LIMIT 1",
                (sig, bid),
            ).fetchone()
            is_reg = 1 if prior is not None else 0
            inc_id = f"inc-{time.strftime('%Y%m%d', time.gmtime(ts))}-{uuid.uuid4().hex[:8]}"
            escalate = 1 if self_rec else 0
            con.execute(
                """
                INSERT INTO incidents (
                    incident_id, signature, build_id, status, severity, is_regression,
                    title, summary, occurrences, reporters_json, references_json,
                    wake_count, escalated_human, created_at, updated_at
                ) VALUES (?, ?, ?, 'open', ?, ?, ?, ?, 1, ?, ?, 0, ?, ?, ?)
                """,
                (
                    inc_id,
                    sig,
                    bid,
                    sev,
                    is_reg,
                    str(title).strip()[:200],
                    str(summary).strip()[:1000],
                    json.dumps(_merge_unique("[]", reporters_in), ensure_ascii=False),
                    json.dumps(_merge_unique("[]", refs, limit=10), ensure_ascii=False),
                    escalate,
                    ts,
                    ts,
                ),
            )
            created = con.execute("SELECT * FROM incidents WHERE incident_id = ?", (inc_id,)).fetchone()
            should_wake = (not paused) and (not self_rec)
            reason = (
                "paused"
                if paused
                else ("self_recursion_blocked" if self_rec else ("regression_opened" if is_reg else "new_incident"))
            )
            return {
                "action": "opened",
                "should_wake": should_wake,
                "reason": reason,
                "pause_reason": pause_reason if paused else None,
                "incident": _row_to_dict(created),
            }

        # Incident existant pour ce couple (signature, build_id)
        inc_id = str(row["incident_id"])
        status = str(row["status"])
        merged_reporters = _merge_unique(row["reporters_json"], reporters_in)
        merged_refs = _merge_unique(row["references_json"], refs, limit=10)
        sev_rank = {"info": 0, "blocking": 1, "urgent": 2}
        next_sev = sev if sev_rank[sev] > sev_rank[str(row["severity"])] else str(row["severity"])
        next_occ = int(row["occurrences"]) + 1

        # Verification de l'expiration du bail si in_progress
        if status == "in_progress" and row["lease_expires_at"] is not None and int(row["lease_expires_at"]) <= ts:
            expired_count = int(row["lease_expired_count"]) + 1
            if expired_count <= 1 and not paused and not self_rec:
                con.execute(
                    """
                    UPDATE incidents
                    SET status = 'open', owner_agent = NULL, lease_expires_at = NULL,
                        lease_expired_count = ?, severity = ?, occurrences = ?,
                        reporters_json = ?, references_json = ?, updated_at = ?
                    WHERE incident_id = ?
                    """,
                    (
                        expired_count,
                        next_sev,
                        next_occ,
                        json.dumps(merged_reporters, ensure_ascii=False),
                        json.dumps(merged_refs, ensure_ascii=False),
                        ts,
                        inc_id,
                    ),
                )
                updated = con.execute("SELECT * FROM incidents WHERE incident_id = ?", (inc_id,)).fetchone()
                return {
                    "action": "lease_expired_reopened",
                    "should_wake": True,
                    "reason": "lease_expired_retry_once",
                    "incident": _row_to_dict(updated),
                }
            # Au-dela d'une relance sur bail expire : coupe-circuit + escalade humaine
            con.execute(
                """
                UPDATE incidents
                SET status = 'open', owner_agent = NULL, lease_expires_at = NULL,
                    lease_expired_count = ?, escalated_human = 1, severity = ?, occurrences = ?,
                    reporters_json = ?, references_json = ?, updated_at = ?
                WHERE incident_id = ?
                """,
                (
                    expired_count,
                    next_sev,
                    next_occ,
                    json.dumps(merged_reporters, ensure_ascii=False),
                    json.dumps(merged_refs, ensure_ascii=False),
                    ts,
                    inc_id,
                ),
            )
            updated = con.execute("SELECT * FROM incidents WHERE incident_id = ?", (inc_id,)).fetchone()
            return {
                "action": "escalated_human",
                "should_wake": False,
                "reason": "lease_expired_limit_reached",
                "incident": _row_to_dict(updated),
            }

        con.execute(
            """
            UPDATE incidents
            SET severity = ?, occurrences = ?, reporters_json = ?,
                references_json = ?, updated_at = ?
            WHERE incident_id = ?
            """,
            (
                next_sev,
                next_occ,
                json.dumps(merged_reporters, ensure_ascii=False),
                json.dumps(merged_refs, ensure_ascii=False),
                ts,
                inc_id,
            ),
        )
        updated = con.execute("SELECT * FROM incidents WHERE incident_id = ?", (inc_id,)).fetchone()

        if status == "open" and int(row["wake_count"]) == 0 and not paused and not self_rec:
            return {
                "action": "open_unwoken",
                "should_wake": True,
                "reason": "first_wake_pending",
                "incident": _row_to_dict(updated),
            }

        reason_map = {
            "open": "already_woken_open",
            "in_progress": "already_in_progress",
            "fixed_on_main": "already_fixed_on_main",
            "resolved": "already_resolved",
            "dismissed": "dismissed_false_positive",
        }
        return {
            "action": "already_handled",
            "should_wake": False,
            "reason": "paused" if paused else reason_map.get(status, status),
            "incident": _row_to_dict(updated),
        }


def mark_woken(con: sqlite3.Connection, incident_id: str, now: int | None = None) -> dict[str, Any]:
    ts = int(time.time()) if now is None else int(now)
    with con:
        con.execute(
            "UPDATE incidents SET wake_count = wake_count + 1, last_wake_at = ?, updated_at = ? "
            "WHERE incident_id = ?",
            (ts, ts, incident_id),
        )
        row = con.execute("SELECT * FROM incidents WHERE incident_id = ?", (incident_id,)).fetchone()
    if row is None:
        raise ValueError(f"incident_not_found:{incident_id}")
    return _row_to_dict(row)


def claim_incident(
    con: sqlite3.Connection,
    incident_id: str,
    owner_agent: str,
    lease_secs: int = DEFAULT_LEASE_SECS,
    now: int | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else int(now)
    lease_until = ts + max(300, int(lease_secs))
    with con:
        row = con.execute("SELECT * FROM incidents WHERE incident_id = ?", (incident_id,)).fetchone()
        if row is None:
            raise ValueError(f"incident_not_found:{incident_id}")
        con.execute(
            """
            UPDATE incidents
            SET status = 'in_progress', owner_agent = ?, lease_expires_at = ?, updated_at = ?
            WHERE incident_id = ?
            """,
            (owner_agent.strip(), lease_until, ts, incident_id),
        )
        updated = con.execute("SELECT * FROM incidents WHERE incident_id = ?", (incident_id,)).fetchone()
    return _row_to_dict(updated)


def mark_fixed_on_main(
    con: sqlite3.Connection,
    incident_id: str,
    commit_sha: str,
    note: str = "",
    now: int | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else int(now)
    with con:
        row = con.execute("SELECT * FROM incidents WHERE incident_id = ?", (incident_id,)).fetchone()
        if row is None:
            raise ValueError(f"incident_not_found:{incident_id}")
        con.execute(
            """
            UPDATE incidents
            SET status = 'fixed_on_main', fix_commit = ?, lease_expires_at = NULL,
                resolved_build_id = NULL, resolution_note = ?, updated_at = ?
            WHERE incident_id = ?
            """,
            (commit_sha.strip()[:64], note.strip()[:500], ts, incident_id),
        )
        updated = con.execute("SELECT * FROM incidents WHERE incident_id = ?", (incident_id,)).fetchone()
    return _row_to_dict(updated)


def resolve_incident(
    con: sqlite3.Connection,
    incident_id: str,
    resolved_build_id: str,
    note: str = "",
    now: int | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else int(now)
    with con:
        row = con.execute("SELECT * FROM incidents WHERE incident_id = ?", (incident_id,)).fetchone()
        if row is None:
            raise ValueError(f"incident_not_found:{incident_id}")
        con.execute(
            """
            UPDATE incidents
            SET status = 'resolved', resolved_build_id = ?, lease_expires_at = NULL,
                resolution_note = ?, updated_at = ?
            WHERE incident_id = ?
            """,
            (resolved_build_id.strip()[:64], note.strip()[:500], ts, incident_id),
        )
        updated = con.execute("SELECT * FROM incidents WHERE incident_id = ?", (incident_id,)).fetchone()
    return _row_to_dict(updated)


def build_contains_fix(build_id: str, fix_commit: str) -> bool:
    if not all(re.fullmatch(r"[0-9a-fA-F]{7,40}", value) for value in (build_id, fix_commit)):
        return False
    try:
        result = subprocess.run(
            ["git", "-C", str(Path(__file__).resolve().parent.parent), "merge-base",
             "--is-ancestor", fix_commit, build_id],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return result.returncode == 0


def resolve_deployed(
    con: sqlite3.Connection,
    resolved_build_id: str,
    note: str = "Deploiement flotte et test fumee verifies.",
    now: int | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else int(now)
    with con:
        rows = con.execute(
            "SELECT * FROM incidents WHERE status = 'fixed_on_main' ORDER BY updated_at ASC"
        ).fetchall()
        resolved_ids: list[str] = []
        reporters: list[str] = []
        seen_rep: set[str] = set()
        for row in rows:
            if not build_contains_fix(resolved_build_id, str(row["fix_commit"] or "")):
                continue
            inc_id = str(row["incident_id"])
            con.execute(
                """
                UPDATE incidents
                SET status = 'resolved', resolved_build_id = ?, lease_expires_at = NULL,
                    resolution_note = ?, updated_at = ?
                WHERE incident_id = ?
                """,
                (resolved_build_id.strip()[:64], note.strip()[:500], ts, inc_id),
            )
            resolved_ids.append(inc_id)
            for rep in _merge_unique(row["reporters_json"], []):
                if rep not in seen_rep:
                    seen_rep.add(rep)
                    reporters.append(rep)
    return {
        "resolved_build_id": resolved_build_id,
        "resolved_count": len(resolved_ids),
        "incident_ids": resolved_ids,
        "reporters_to_notify": reporters,
    }


def dismiss_incident(
    con: sqlite3.Connection,
    incident_id: str,
    reason: str,
    now: int | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else int(now)
    with con:
        row = con.execute("SELECT * FROM incidents WHERE incident_id = ?", (incident_id,)).fetchone()
        if row is None:
            raise ValueError(f"incident_not_found:{incident_id}")
        con.execute(
            """
            UPDATE incidents
            SET status = 'dismissed', lease_expires_at = NULL,
                resolution_note = ?, updated_at = ?
            WHERE incident_id = ?
            """,
            (reason.strip()[:500], ts, incident_id),
        )
        updated = con.execute("SELECT * FROM incidents WHERE incident_id = ?", (incident_id,)).fetchone()
    result = _row_to_dict(updated)
    # Contrôle systématique après le classement, sans altérer la base ni publier de règle.
    try:
        path = Path(__file__).resolve().with_name("incident-rules.py")
        spec = importlib.util.spec_from_file_location("bridget_dismiss_rules", path)
        rules = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(rules)
        result["preflight_review"] = rules.dismissal_review(
            rules.load(), result["signature"], result["title"]
        )
    except (OSError, ValueError, ImportError, SyntaxError, AttributeError, TypeError):
        result["preflight_review"] = {
            "status": "catalog_unavailable",
            "next_action": "Classement enregistré. Vérifiez le catalogue avant de conclure sur les prochains signalements.",
        }
    return result


def can_autostart(
    con: sqlite3.Connection,
    *,
    signature: str = "",
    max_per_hour: int | None = None,
    now: int | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else int(now)
    paused, pause_reason = is_paused(con)
    if paused:
        return {"allowed": False, "reason": "paused", "pause_reason": pause_reason}
    if _is_self_recursion(signature):
        return {"allowed": False, "reason": "self_recursion_blocked"}
    limit = (
        int(max_per_hour)
        if max_per_hour is not None
        else int(_get_meta(con, "max_autostart_per_hour", str(DEFAULT_MAX_AUTOSTART_PER_HOUR)))
    )
    row = con.execute(
        "SELECT COUNT(*) AS cnt FROM autostart_events "
        "WHERE created_at >= ? AND mode IN ('session_host', 'headless')",
        (ts - 3600,),
    ).fetchone()
    used = int(row["cnt"]) if row else 0
    if used >= limit:
        return {
            "allowed": False,
            "reason": "hourly_budget_exceeded",
            "used_last_hour": used,
            "max_per_hour": limit,
        }
    return {
        "allowed": True,
        "reason": "ok",
        "used_last_hour": used,
        "max_per_hour": limit,
    }


def record_autostart(
    con: sqlite3.Connection,
    *,
    mode: str,
    incident_id: str | None = None,
    specialist_agent_id: str | None = None,
    host_id: str | None = None,
    session_ref: str | None = None,
    reason: str = "",
    now: int | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else int(now)
    ev_id = f"as-{uuid.uuid4().hex[:12]}"
    with con:
        con.execute(
            """
            INSERT INTO autostart_events (
                event_id, incident_id, specialist_agent_id, mode, host_id, session_ref, reason, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (ev_id, incident_id, specialist_agent_id, mode, host_id, session_ref, reason[:300], ts),
        )
    return {
        "event_id": ev_id,
        "incident_id": incident_id,
        "mode": mode,
        "host_id": host_id,
        "session_ref": session_ref,
        "created_at": ts,
    }


# ---------------------------------------------------------------------------
# Contrat generique d'hebergeur de session (session_host, 0 couplage UI)
# ---------------------------------------------------------------------------


def host_heartbeat(
    con: sqlite3.Connection,
    *,
    host_id: str,
    kind: str,
    machine_id: str,
    projects: list[str],
    capabilities: dict[str, Any] | None = None,
    ttl_secs: int = DEFAULT_HOST_TTL_SECS,
    status: str = "online",
    now: int | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else int(now)
    with con:
        con.execute(
            """
            INSERT INTO session_hosts (
                host_id, kind, machine_id, projects_json, capabilities_json, heartbeat_at, ttl_secs, status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(host_id) DO UPDATE SET
                kind = excluded.kind,
                machine_id = excluded.machine_id,
                projects_json = excluded.projects_json,
                capabilities_json = excluded.capabilities_json,
                heartbeat_at = excluded.heartbeat_at,
                ttl_secs = excluded.ttl_secs,
                status = excluded.status
            """,
            (
                host_id.strip(),
                kind.strip(),
                machine_id.strip(),
                json.dumps(projects or ["*"], ensure_ascii=False),
                json.dumps(capabilities or {"open_session": True}, ensure_ascii=False),
                ts,
                max(10, int(ttl_secs)),
                status.strip(),
            ),
        )
    return {"host_id": host_id, "heartbeat_at": ts, "status": status}


def list_live_hosts(
    con: sqlite3.Connection,
    *,
    project_id: str | None = None,
    now: int | None = None,
) -> list[dict[str, Any]]:
    ts = int(time.time()) if now is None else int(now)
    rows = con.execute("SELECT * FROM session_hosts ORDER BY heartbeat_at DESC").fetchall()
    live: list[dict[str, Any]] = []
    for row in rows:
        hb = int(row["heartbeat_at"])
        ttl = int(row["ttl_secs"])
        if row["status"] != "online" or (ts - hb) > ttl:
            continue
        try:
            projects = json.loads(row["projects_json"])
        except json.JSONDecodeError:
            projects = []
        try:
            caps = json.loads(row["capabilities_json"])
        except json.JSONDecodeError:
            caps = {}
        if project_id and "*" not in projects and project_id not in projects:
            continue
        if not caps.get("open_session", True):
            continue
        live.append(
            {
                "host_id": row["host_id"],
                "kind": row["kind"],
                "machine_id": row["machine_id"],
                "projects": projects,
                "capabilities": caps,
                "heartbeat_at": hb,
                "age_secs": max(0, ts - hb),
            }
        )
    return live


def create_open_request(
    con: sqlite3.Connection,
    *,
    host_id: str,
    project_id: str,
    cwd: str,
    title: str,
    initial_prompt: str,
    incident_id: str | None = None,
    specialist_agent_id: str | None = None,
    ttl_secs: int = DEFAULT_OPEN_REQUEST_TTL_SECS,
    now: int | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else int(now)
    req_id = f"sopen-{uuid.uuid4().hex[:12]}"
    expires_at = ts + max(5, int(ttl_secs))
    with con:
        con.execute(
            """
            INSERT INTO session_open_requests (
                request_id, host_id, incident_id, specialist_agent_id, project_id,
                cwd, title, initial_prompt, status, created_at, expires_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
            """,
            (
                req_id,
                host_id,
                incident_id,
                specialist_agent_id,
                project_id,
                cwd,
                title[:200],
                initial_prompt[:8000],
                ts,
                expires_at,
                ts,
            ),
        )
        row = con.execute("SELECT * FROM session_open_requests WHERE request_id = ?", (req_id,)).fetchone()
    return dict(row)


def poll_open_requests(con: sqlite3.Connection, host_id: str, now: int | None = None) -> list[dict[str, Any]]:
    ts = int(time.time()) if now is None else int(now)
    with con:
        con.execute(
            "UPDATE session_open_requests SET status = 'expired', updated_at = ? "
            "WHERE status = 'pending' AND expires_at <= ?",
            (ts, ts),
        )
    rows = con.execute(
        "SELECT * FROM session_open_requests WHERE host_id = ? AND status = 'pending' AND expires_at > ? "
        "ORDER BY created_at ASC LIMIT 5",
        (host_id, ts),
    ).fetchall()
    return [dict(r) for r in rows]


def complete_open_request(
    con: sqlite3.Connection,
    request_id: str,
    *,
    accepted: bool,
    session_ref: str | None = None,
    error: str | None = None,
    now: int | None = None,
) -> dict[str, Any]:
    ts = int(time.time()) if now is None else int(now)
    status = "accepted" if accepted else "failed"
    with con:
        con.execute(
            """
            UPDATE session_open_requests
            SET status = ?, session_ref = ?, error = ?, updated_at = ?
            WHERE request_id = ? AND status = 'pending'
            """,
            (status, session_ref, (error or "")[:400] if error else None, ts, request_id),
        )
        row = con.execute("SELECT * FROM session_open_requests WHERE request_id = ?", (request_id,)).fetchone()
    if row is None:
        raise ValueError(f"open_request_not_found:{request_id}")
    return dict(row)


def get_open_request(con: sqlite3.Connection, request_id: str, now: int | None = None) -> dict[str, Any] | None:
    ts = int(time.time()) if now is None else int(now)
    with con:
        con.execute(
            "UPDATE session_open_requests SET status = 'expired', updated_at = ? "
            "WHERE request_id = ? AND status = 'pending' AND expires_at <= ?",
            (ts, request_id, ts),
        )
    row = con.execute("SELECT * FROM session_open_requests WHERE request_id = ?", (request_id,)).fetchone()
    return dict(row) if row else None


def get_snapshot(con: sqlite3.Connection, limit: int = 50, now: int | None = None) -> dict[str, Any]:
    ts = int(time.time()) if now is None else int(now)
    paused, pause_reason = is_paused(con)
    max_per_hour = int(_get_meta(con, "max_autostart_per_hour", str(DEFAULT_MAX_AUTOSTART_PER_HOUR)))
    used_row = con.execute(
        "SELECT COUNT(*) AS cnt FROM autostart_events "
        "WHERE created_at >= ? AND mode IN ('session_host', 'headless')",
        (ts - 3600,),
    ).fetchone()
    used_last_hour = int(used_row["cnt"]) if used_row else 0

    counts_rows = con.execute("SELECT status, COUNT(*) AS cnt FROM incidents GROUP BY status").fetchall()
    counts = {k: 0 for k in ("open", "in_progress", "fixed_on_main", "resolved", "dismissed")}
    for r in counts_rows:
        counts[str(r["status"])] = int(r["cnt"])

    inc_rows = con.execute(
        "SELECT * FROM incidents ORDER BY "
        "CASE status WHEN 'open' THEN 0 WHEN 'in_progress' THEN 1 WHEN 'fixed_on_main' THEN 2 ELSE 3 END, "
        "updated_at DESC LIMIT ?",
        (max(1, int(limit)),),
    ).fetchall()
    ev_rows = con.execute(
        "SELECT * FROM autostart_events ORDER BY created_at DESC LIMIT 10"
    ).fetchall()
    return {
        "now": ts,
        "paused": paused,
        "pause_reason": pause_reason,
        "autostart_last_hour": used_last_hour,
        "max_autostart_per_hour": max_per_hour,
        "counts": counts,
        "live_session_hosts": list_live_hosts(con, now=ts),
        "incidents": [_row_to_dict(r) for r in inc_rows],
        "recent_autostarts": [dict(r) for r in ev_rows],
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=DEFAULT_INCIDENTS_DB)
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_rep = sub.add_parser("report")
    p_rep.add_argument("--signature", required=True)
    p_rep.add_argument("--build-id", required=True)
    p_rep.add_argument("--title", required=True)
    p_rep.add_argument("--summary", required=True)
    p_rep.add_argument("--severity", choices=("info", "blocking", "urgent"), default="info")
    p_rep.add_argument("--reporter", default=None)
    p_rep.add_argument("--ref", action="append", default=[])

    p_woken = sub.add_parser("mark-woken")
    p_woken.add_argument("--id", required=True)

    p_claim = sub.add_parser("claim")
    p_claim.add_argument("--id", required=True)
    p_claim.add_argument("--owner", required=True)
    p_claim.add_argument("--lease-secs", type=int, default=DEFAULT_LEASE_SECS)

    p_fixed = sub.add_parser("fixed-on-main")
    p_fixed.add_argument("--id", required=True)
    p_fixed.add_argument("--commit", required=True)
    p_fixed.add_argument("--note", default="")

    p_res = sub.add_parser("resolve")
    p_res.add_argument("--id", required=True)
    p_res.add_argument("--build-id", required=True)
    p_res.add_argument("--note", default="")

    p_rdep = sub.add_parser("resolve-deployed")
    p_rdep.add_argument("--build-id", required=True)
    p_rdep.add_argument("--note", default="Deploiement flotte et test fumee verifies.")

    p_dis = sub.add_parser("dismiss")
    p_dis.add_argument("--id", required=True)
    p_dis.add_argument("--reason", required=True)

    p_pause = sub.add_parser("pause")
    p_pause.add_argument("--reason", default="Pause demandee par l'operateur")

    sub.add_parser("resume")

    p_stat = sub.add_parser("status")
    p_stat.add_argument("--limit", type=int, default=50)

    p_hb = sub.add_parser("host-heartbeat")
    p_hb.add_argument("--host-id", required=True)
    p_hb.add_argument("--kind", default="interactive_ui")
    p_hb.add_argument("--machine-id", required=True)
    p_hb.add_argument("--project", action="append", default=[])
    p_hb.add_argument("--ttl-secs", type=int, default=DEFAULT_HOST_TTL_SECS)
    p_hb.add_argument("--status", default="online")

    p_hpoll = sub.add_parser("host-poll")
    p_hpoll.add_argument("--host-id", required=True)

    p_hcomp = sub.add_parser("host-complete")
    p_hcomp.add_argument("--request-id", required=True)
    p_hcomp.add_argument("--accepted", action="store_true")
    p_hcomp.add_argument("--session-ref", default=None)
    p_hcomp.add_argument("--error", default=None)

    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    con = connect_db(args.db)
    try:
        if args.cmd == "report":
            out = report_incident(
                con,
                signature=args.signature,
                build_id=args.build_id,
                title=args.title,
                summary=args.summary,
                severity=args.severity,
                reporter=args.reporter,
                references=args.ref,
            )
        elif args.cmd == "mark-woken":
            out = mark_woken(con, args.id)
        elif args.cmd == "claim":
            out = claim_incident(con, args.id, args.owner, lease_secs=args.lease_secs)
        elif args.cmd == "fixed-on-main":
            out = mark_fixed_on_main(con, args.id, args.commit, note=args.note)
        elif args.cmd == "resolve":
            out = resolve_incident(con, args.id, args.build_id, note=args.note)
        elif args.cmd == "resolve-deployed":
            out = resolve_deployed(con, args.build_id, note=args.note)
        elif args.cmd == "dismiss":
            out = dismiss_incident(con, args.id, args.reason)
        elif args.cmd == "pause":
            out = set_paused(con, True, reason=args.reason)
        elif args.cmd == "resume":
            out = set_paused(con, False, reason="")
        elif args.cmd == "status":
            out = get_snapshot(con, limit=args.limit)
        elif args.cmd == "host-heartbeat":
            out = host_heartbeat(
                con,
                host_id=args.host_id,
                kind=args.kind,
                machine_id=args.machine_id,
                projects=args.project or ["*"],
                ttl_secs=args.ttl_secs,
                status=args.status,
            )
        elif args.cmd == "host-poll":
            out = {"requests": poll_open_requests(con, args.host_id)}
        elif args.cmd == "host-complete":
            out = complete_open_request(
                con,
                args.request_id,
                accepted=args.accepted,
                session_ref=args.session_ref,
                error=args.error,
            )
        else:
            raise ValueError(f"unknown_cmd:{args.cmd}")
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0
    finally:
        con.close()


if __name__ == "__main__":
    sys.exit(main())
