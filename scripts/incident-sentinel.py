#!/usr/bin/env python3
"""Sentinelle proactive 0-jeton des anomalies Bridget sur le serveur maitre.

Lit uniquement la base SQLite Bridget en lecture seule et l'espace disque
local. N'invoque aucun modele LLM. Synchronise chaque anomalie avec le registre
partage d'incidents (`incidents.db`) :
- seul un nouvel incident `open`, une regression sur un nouveau `build_id` ou
  un bail expire (au plus 1 fois) declenche un reveil `intent="queue"` ;
- si l'incident est deja `in_progress`, `fixed_on_main`, `resolved` ou
  `dismissed`, aucun reveil n'est envoye (zero spam) ;
- si le mainteneur Bridget est hors ligne, confie le reveil borne a
  `maintainer-wake.py` (hebergeur de session interactif si vivant, puis repli
  natif headless, avec plafond 2 demarrages/heure et anti-recursion).
"""

from __future__ import annotations

import argparse
import contextlib
from datetime import datetime, timezone
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import time
from typing import Any

DEFAULT_DB = Path.home() / ".cache" / "bridget-core" / "bridget.db"
DEFAULT_INCIDENTS_DB = Path.home() / ".cache" / "bridget-core" / "incidents.db"
DEFAULT_WINDOW_SECS = 15 * 60
DEFAULT_STUCK_DISPATCH_SECS = 15 * 60
DEFAULT_MAX_STUCK_AGE_SECS = 24 * 3600
DEFAULT_MIN_REFUSALS = 2
DEFAULT_DISK_WARN_PCT = 85.0
DEFAULT_DISK_CRIT_PCT = 90.0
ACTIVE_BUSY_STATES = {"busy", "working", "running", "in_turn", "streaming"}
CONNECTED_IDLE_STATES = {"connected", "idle", "ready"}
PREPARE_ERROR_MARKERS = (
    "remote_commit_view_prepare:",
    "remote_workspace_prepare:",
    "workspace_prepare_failed",
)
# Refus de securite legitimes lies au contenu du depot appelant (ex. lien
# symbolique absolu ou cyclique suivi dans Git) : ne doivent pas paginer le
# mainteneur Bridget comme panne bloquante tant que la tache ne reste pas
# bloquee en etat queued.
CALLER_WORKSPACE_PREPARE_CAUSES = (
    "cause=link_outside_view",
    "cause=link_cycle",
    "cause=link_unsupported",
)
SILENT_RECENT_CONTACT_SECS = 6 * 3600
_T3_RELAY_REPLY_ID_RE = re.compile(
    r"^t3-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
)
_T3_RELAY_PREFIX = "↪ Réponse à "
# Le signaleur dit lui-même que rien n'est bloqué : incident à traiter, mais pas urgent.
_SILENT_NON_BLOCKING_RE = re.compile(
    r"(?i)(pas de panne|aucun blocage|sans blocage|non bloquant|rien n.est bloqu|"
    r"aucune action (?:attendue|requise)|contournement|contourn[eé])"
)
# Compte rendu d'une correction faite par l'auteur lui-même (inc-20261222-8df4cdc2),
# sauf s'il ajoute qu'un problème demeure ou demande quelque chose.
_SILENT_SELF_FIXED_RE = re.compile(
    # « livré et activé » : compte rendu de livraison (inc-20261223-89641892), même s'il
    # cite un état technique comme « unavailable ».
    r"(?i)(\bj.ai (?:déjà )?corrig[eé]|\blivrée?s? et activée?s?\b)"
)
_SILENT_STILL_OPEN_RE = re.compile(
    r"(?i)(persist|récidiv|\bmais\b|\bpas (?:encore )?(?:actif|activ|livr|corrig|résolu)|"
    r"\b(?:reste|toujours|encore)\s+(?:\w+\s+)?(?:bloqu|en panne|en échec|indisponible|refus|à )|"
    r"\b(?:peux-tu|pouvez-vous|merci de|il faut|à corriger|à vérifier)\b|"
    r"(?<!0 )(?<!aucune )(?<!sans )\berreur|\béchou|(?<!aucun )\béchec|(?<!aucune )\bpanne|\bcrash|\?)"
)
_SILENT_INCIDENT_MARKER_RE = re.compile(
    r"(?i)\b("
    r"signalement|incident|erreur|refus[eé]?|echec|échec|panne|bloqu[eé]|"
    r"timeout|crash|defaut|défaut|anomalie|injoignable|indisponible|"
    r"absent|impossible|echoue|échoue|failed|error|refused|unavailable|stuck"
    r")\b"
)
# Réponse à un avis du mainteneur : le signalement cité est le sien (inc-20261224-d0962b2c).
_THANKS_FOR_REPORT_RE = re.compile(r"(?i)\bmerci (?:beaucoup )?(?:pour|de) (?:le|ce|ton|votre) signalement\b")
_BENIGN_INFO_HEADER_RE = re.compile(r"(?i)^(?:info|avis|pour info|fyi)\b")
# Avis automatiques d'actualisation/rétablissement de liaison émis par Bridget
# sous sender="human" lors d'une bascule (inc-20270102-1d9ff7cb / ab68a5c9).
_MAINTENANCE_LINK_NOTICE_RE = re.compile(
    r"^Bridget va actualiser sa liaison\. Le tour en cours peut continuer\. "
    r"Ne renvoie aucune demande pendant la reconnexion\.$"
    r"|^Liaison Bridget r[ée]tablie(?: sur [^.]*)?\. Tu peux reprendre le travail restant\. "
    r"Conserve le m[êe]me fil et v[ée]rifie le re[çc]u de ta mission avant tout renvoi\.$"
)


def _load_sibling(filename: str, mod_name: str):
    path = Path(__file__).resolve().parent / filename
    spec = importlib.util.spec_from_file_location(mod_name, path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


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


def fetch_live_agent_states(bridget_bin: str | None) -> dict[str, dict[str, str]] | None:
    """Interroge l'etat live des agents en memoire dans bridget-core (0 jeton LLM).

    Retourne `{agent_id: {"state": ..., "display_name": ...}}` ou `None` si le
    daemon n'est pas joignable. Evite de se fier a `agent_tracking.snapshot`,
    qui est une fiche statique de secours figee au `bind()` et non mise a jour
    sur les transitions `TurnState` (`connected` <-> `busy`).
    """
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
    result: dict[str, dict[str, str]] = {}
    for item in agents:
        if not isinstance(item, dict):
            continue
        agent_id = str(item.get("agent_id") or "").strip()
        if not agent_id:
            continue
        state = str(item.get("state") or "unknown").strip().lower()
        display_name = str(item.get("display_name") or "").strip()
        result[agent_id] = {"state": state, "display_name": display_name}
    return result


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
                "title": f"Refus repete {code}",
                "references": info["request_ids"],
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
        state = str(payload.get("state") or "")
        if state != "queued" and any(cause in error_text for cause in CALLER_WORKSPACE_PREPARE_CAUSES):
            continue
        sig = _normalize_prepare_signature(error_text)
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
        severity = "urgent" if info["stuck_queued"] > 0 else "blocking"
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
                "title": f"Echec preparation {sig[:80]}",
                "references": info["task_ids"],
                "summary": (
                    f"Echec de preparation avant demarrage ({sig}) : "
                    f"{info['count']} tache(s) en {window_secs // 60} min "
                    f"(ex. {', '.join(info['task_ids'])}).{stuck_note}"
                ),
            }
        )
    return anomalies


def _native_delivery_enqueued_at(
    con: sqlite3.Connection,
    idempotency_key: str,
    recipient_agent: str,
    issued_at: int,
    has_delegations: bool,
    has_graphs: bool,
    has_ledger: bool,
) -> int:
    """Calcule la vraie date de mise en file d'une livraison native.

    Pour les avis de fin de tache (`native-result-*`, `native-failure-*`,
    y compris les rondes `-r2`, `-r3`...) et les avis de fin de graphe
    (`native-graph-result-*`, `native-graph-failure-*`), `idempotency_records.issued_at`
    porte la date de creation de la tache ou du graphe (parfois plusieurs heures
    plus tot), pas la date d'envoi de l'avis. On croise donc `ledger.ts`
    (horodatage reel d'ecriture du message), `native_delegation_graphs.updated_at`
    et `native_delegations.payload` (`completed_at`/`updated_at`).
    """
    best = issued_at

    if has_ledger and idempotency_key and recipient_agent:
        row = con.execute(
            "SELECT MAX(ts) AS ts FROM ledger WHERE id = ? AND target = ?",
            (idempotency_key, recipient_agent),
        ).fetchone()
        if row and row["ts"]:
            best = max(best, int(row["ts"]))

    if has_graphs:
        graph_id = None
        for prefix in ("native-graph-result-", "native-graph-failure-"):
            if idempotency_key.startswith(prefix):
                graph_id = idempotency_key[len(prefix) :].strip()
                break
        if graph_id:
            row = con.execute(
                "SELECT updated_at, payload FROM native_delegation_graphs WHERE graph_id = ? LIMIT 1",
                (graph_id,),
            ).fetchone()
            if row:
                if row["updated_at"]:
                    best = max(best, int(row["updated_at"]))
                if row["payload"]:
                    try:
                        payload = json.loads(row["payload"])
                        best = max(
                            best,
                            int(payload.get("completed_at") or 0),
                            int(payload.get("updated_at") or 0),
                        )
                    except (TypeError, json.JSONDecodeError):
                        pass

    if has_delegations:
        task_id = None
        for prefix in ("native-result-", "native-failure-"):
            if idempotency_key.startswith(prefix):
                raw = idempotency_key[len(prefix) :].strip()
                task_id = re.sub(r"-r\d+$", "", raw)
                break
        if task_id:
            row = con.execute(
                "SELECT payload FROM native_delegations WHERE task_id = ? LIMIT 1",
                (task_id,),
            ).fetchone()
            if row and row["payload"]:
                try:
                    payload = json.loads(row["payload"])
                    best = max(
                        best,
                        int(payload.get("completed_at") or 0),
                        int(payload.get("updated_at") or 0),
                    )
                except (TypeError, json.JSONDecodeError):
                    pass

    return best


def _confirmed_after_busy_turn(con: sqlite3.Connection, rows: list[sqlite3.Row], now: int) -> bool:
    """Exiger chaque reçu initial, y compris au-delà des trois exemples affichés."""
    end = int(time.time())
    for row in rows:
        ack = con.execute(
            """
            SELECT 1 FROM send_deliveries
            WHERE delivery_id=:delivery_id AND queue_rank=:queue_rank
              AND recipient_agent=:recipient_agent AND recipient_instance_id=:recipient_instance_id
              AND turn_gate=:turn_gate AND delivery_generation=:delivery_generation
              AND idempotency_key=:idempotency_key AND phase='acked'
              AND acked_at BETWEEN :start AND :end
            """, {**dict(row), "start": now, "end": end},
        ).fetchone()
        if not ack:
            return False
    return True


def detect_stuck_dispatching(
    con: sqlite3.Connection,
    now: int,
    stuck_secs: int = DEFAULT_STUCK_DISPATCH_SECS,
    max_age_secs: int = DEFAULT_MAX_STUCK_AGE_SECS,
    live_agents: dict[str, dict[str, str]] | None = None,
    require_live: bool = False,
    progressing: list[dict[str, Any]] | None = None,
    confirm_queued: bool = False,
) -> list[dict[str, Any]]:
    """Detecte les livraisons bloquees en dispatching vers un agent connecte non occupe.

    Quand `live_agents` est fourni (sortie live de `bridget agents --json --global`),
    son etat fait autorite sur `agent_tracking.snapshot` :
    - evite les faux positifs quand un agent est reellement `busy` ou hors ligne
      alors que sa fiche statique SQLite reste figee a `connected` ;
    - evite les faux negatifs quand un agent est reellement `connected` alors que
      sa fiche statique SQLite est restee figee a `busy`.
    Si `require_live=True` et `live_agents is None` (daemon temporairement
    injoignable), on n'emet aucune alerte sur la fiche perimee.
    """
    if not (table_exists(con, "send_deliveries") and table_exists(con, "idempotency_records")):
        return []
    has_tracking = table_exists(con, "agent_tracking")
    if live_agents is None and (require_live or not has_tracking):
        return []

    has_delegations = table_exists(con, "native_delegations")
    has_graphs = table_exists(con, "native_delegation_graphs")
    has_ledger = table_exists(con, "ledger")
    cutoff = now - stuck_secs
    oldest = now - max_age_secs
    if has_tracking:
        rows = con.execute(
            """
            SELECT
                d.delivery_id,
                d.idempotency_key,
                d.recipient_agent,
                d.turn_gate,
                d.recipient_instance_id,
                d.queue_rank,
                d.delivery_generation,
                CASE WHEN json_valid(CAST(d.message_bytes AS TEXT))
                     THEN json_extract(CAST(d.message_bytes AS TEXT), '$._delivery_mode')
                END AS delivery_mode,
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
            ORDER BY i.issued_at ASC
            """,
            (now, cutoff),
        ).fetchall()
    else:
        rows = con.execute(
            """
            SELECT
                d.delivery_id,
                d.idempotency_key,
                d.recipient_agent,
                d.turn_gate,
                d.recipient_instance_id,
                d.queue_rank,
                d.delivery_generation,
                CASE WHEN json_valid(CAST(d.message_bytes AS TEXT))
                     THEN json_extract(CAST(d.message_bytes AS TEXT), '$._delivery_mode')
                END AS delivery_mode,
                i.issued_at,
                NULL AS snapshot
            FROM send_deliveries d
            JOIN idempotency_records i
              ON i.issuer_scope = d.issuer_scope
             AND i.operation_kind = d.operation_kind
             AND i.idempotency_key = d.idempotency_key
            WHERE d.phase = 'dispatching'
              AND d.expires_at > ?
              AND i.issued_at <= ?
            ORDER BY i.issued_at ASC
            """,
            (now, cutoff),
        ).fetchall()

    grouped: dict[str, dict[str, Any]] = {}
    for row in rows:
        enqueued_at = _native_delivery_enqueued_at(
            con,
            str(row["idempotency_key"] or ""),
            str(row["recipient_agent"] or ""),
            int(row["issued_at"]),
            has_delegations,
            has_graphs,
            has_ledger,
        )
        if enqueued_at > cutoff or enqueued_at < oldest:
            continue

        recipient = str(row["recipient_agent"])
        snap_state = "unknown"
        display_name = recipient
        if row["snapshot"]:
            try:
                snap = json.loads(row["snapshot"])
                snap_state = str(snap.get("state") or "unknown").strip().lower()
                if snap.get("display_name"):
                    display_name = str(snap["display_name"])
            except (TypeError, json.JSONDecodeError):
                pass

        if live_agents is not None:
            live_entry = live_agents.get(recipient)
            if live_entry is not None:
                agent_state = str(live_entry.get("state") or "unknown").strip().lower()
                if live_entry.get("display_name"):
                    display_name = str(live_entry["display_name"])
            else:
                agent_state = "unobserved"
        else:
            agent_state = snap_state

        if agent_state in ACTIVE_BUSY_STATES or agent_state not in CONNECTED_IDLE_STATES:
            continue

        age_secs = max(0, now - enqueued_at)
        bucket = grouped.setdefault(
            recipient,
            {
                "display_name": display_name,
                "agent_state": agent_state,
                "count": 0,
                "max_age_secs": 0,
                "delivery_ids": [],
                "heads": {},
                "pending": [],
            },
        )
        bucket["pending"].append(row)
        lane = (row["recipient_instance_id"], row["turn_gate"])
        rank = row["queue_rank"]
        heads = bucket["heads"]
        heads[lane] = min(heads.get(lane, rank), rank)
        bucket["count"] += 1
        bucket["max_age_secs"] = max(bucket["max_age_secs"], age_secs)
        if len(bucket["delivery_ids"]) < 3:
            bucket["delivery_ids"].append(str(row["delivery_id"]))

    anomalies: list[dict[str, Any]] = []
    rechecked = False
    for recipient, info in sorted(grouped.items()):
        age_min = info["max_age_secs"] // 60
        # Un accusé passé devant la tête, ou celui d'une autre instance,
        # ne prouve aucune progression de cette file. En cas de doute, alerter.
        recent = con.execute(
            """
            SELECT recipient_instance_id, turn_gate, MAX(queue_rank) AS last_rank,
                   MAX(acked_at) AS last_ack
            FROM send_deliveries
            WHERE recipient_agent = ? AND phase = 'acked' AND acked_at > ? AND acked_at <= ?
            GROUP BY recipient_instance_id, turn_gate
            """,
            (recipient, cutoff, now),
        )
        receipts = {(r["recipient_instance_id"], r["turn_gate"]): r for r in recent}
        heads = info["heads"]
        if all(lane[0] and lane in receipts and receipts[lane]["last_rank"] < rank
               for lane, rank in heads.items()):
            if progressing is not None:
                progressing.append({
                    "recipient": recipient, "waiting": info["count"], "max_age_minutes": age_min,
                    "last_ack_at": min(receipts[lane]["last_ack"] for lane in heads),
                })
            continue
        # À la fin du tour, la présence repasse à connecté avant les accusés.
        # Une seule fenêtre commune, sans transaction ouverte ni reprise de message.
        pending = info["pending"]
        if confirm_queued and not con.in_transaction and all(
            row["delivery_mode"] == "queued_peer_busy" and row["recipient_instance_id"] for row in pending
        ):
            if not rechecked:
                time.sleep(5)
                rechecked = True
            try:
                if _confirmed_after_busy_turn(con, pending, now):
                    continue
            except sqlite3.Error:
                # Aucune preuve de remise si la seconde lecture échoue.
                pass
        anomalies.append(
            {
                "key": f"stuck_dispatching:{recipient}",
                "kind": "stuck_dispatching",
                "severity": "blocking",
                "title": f"Livraison bloquee vers {info['display_name']}",
                "references": info["delivery_ids"],
                "summary": (
                    f"Livraison bloquee en dispatching vers {info['display_name']} "
                    f"({recipient}, etat={info['agent_state']}) : {info['count']} message(s), "
                    f"age max {age_min} min (ex. {', '.join(info['delivery_ids'])})."
                ),
            }
        )
    return anomalies


# Relevé indépendant de la voie de réveil. Aucun signal, aucune lecture des
# arguments, de l'environnement ou des répertoires de travail des commandes.
def _observation_supported():
    return sys.platform == "darwin" or (sys.platform == "linux" and hasattr(time, "CLOCK_BOOTTIME"))


def _mac_process_info(pid: int):
    import ctypes
    import errno

    # Darwin, sys/proc_info.h, PROC_PIDTBSDINFO. Ne jamais interpréter une
    # lecture partielle comme la fiche du processus indiqué par le marqueur.
    query = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True).proc_pidinfo
    query.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
    query.restype = ctypes.c_int
    data = ctypes.create_string_buffer(136)
    size = query(pid, 3, 0, data, len(data))
    if size != len(data):
        if not size and ctypes.get_errno() == errno.ESRCH:
            return None
        raise OSError("Identité du processus non vérifiable")
    return data.raw


def _managed_age(pid: int, birth: int) -> int | None:
    if sys.platform == "darwin":
        import struct
        # proc_bsdinfo, même naissance en microsecondes que managed_process.rs.
        # Les 48 octets de noms sont ignorés.
        raw = _mac_process_info(pid)
        if not raw or len(raw) != 136:
            return None
        fields = struct.unpack("=12I48x6I2Q", raw)
        if (fields[1] not in (2, 3, 4) or fields[3] != pid or fields[13] != pid
                or fields[5] != os.getuid() or fields[7] != os.getuid()
                or fields[19] >= 1_000_000 or fields[18] * 1_000_000 + fields[19] != birth):
            return None
        return (time.time_ns() // 1000 - birth) // 1_000_000
    if sys.platform != "linux":
        return None
    proc = Path("/proc") / str(pid)
    if proc.stat().st_uid != os.getuid():
        return None
    # Même unité et mêmes champs que managed_process::process_snapshot.
    fields = (proc / "stat").read_bytes().rsplit(b")", 1)[-1].split()
    if (len(fields) < 20 or fields[0] in (b"Z", b"X", b"x")
            or int(fields[2]) != pid or int(fields[19]) != birth):
        return None
    return int(time.clock_gettime(time.CLOCK_BOOTTIME) - birth / os.sysconf("SC_CLK_TCK"))


def _valid_marker(m):
    return (isinstance(m, dict)
            and all(type(m.get(k)) is int and 0 < m[k] <= 2**63 - 1 for k in ("birth", "pgid", "generation"))
            and 1 < m["pgid"] <= 2**31 - 1
            and all(isinstance(m.get(k), str) and re.fullmatch(r"[a-zA-Z0-9._:-]{1,160}", m[k])
                    for k in ("instance_id", "command_id")))


def managed_observations(directory: Path, now: int) -> list:
    """Uniquement les marqueurs privés écrits par le superviseur de ce poste."""
    import stat

    out = []
    flags = os.O_RDONLY | os.O_NOFOLLOW
    with contextlib.ExitStack() as stack:
        root = os.open(directory, flags | os.O_DIRECTORY)
        stack.callback(os.close, root)
        info = os.fstat(root)
        if info.st_uid != os.getuid() or info.st_mode & 0o022:
            raise PermissionError("Répertoire de supervision non privé")
        with os.scandir(root) as files:
            for index, file in enumerate(files):
                if index >= 4096:
                    raise ValueError("Trop de marqueurs pour garantir un relevé complet")
                if not file.name.endswith(".json") or not file.is_file(follow_symlinks=False):
                    continue
                try:
                    with os.fdopen(os.open(file.name, flags | os.O_NONBLOCK, dir_fd=root), "rb") as stream:
                        meta = os.fstat(stream.fileno())
                        if (not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid()
                                or meta.st_nlink != 1 or meta.st_mode & 0o077 or meta.st_size > 4096):
                            continue
                        marker = json.loads(stream.read(4097))
                    if not _valid_marker(marker) or set(marker) != {
                        "pgid", "birth", "instance_id", "generation", "command_id"
                    }:
                        continue
                    age = _managed_age(marker["pgid"], marker["birth"])
                    if age is not None and age > 21600:
                        out.append(dict(marker, age_secs=age, observed_at=now))
                except (FileNotFoundError, ValueError, RecursionError):
                    continue
    return out


def closed_command_reports(con, observations, now, machine=None):
    """Le lien et la mission doivent tous deux être clos, sur la même génération."""
    # Un même lancement ne peut pas désigner deux groupes physiques.
    # Contrôler tout le relevé avant de retenir un résultat, quel que soit l'ordre.
    unique = {}
    conflicts = set()
    for item in observations:
        if not (_valid_marker(item) and type(item.get("observed_at")) is int
                and now - 60 <= item["observed_at"] <= now
                and type(item.get("age_secs")) is int and 21600 < item["age_secs"] <= item["observed_at"]):
            continue
        key = item["command_id"]
        other = unique.setdefault(key, item)
        if any(other[k] != item[k] for k in ("instance_id", "generation", "pgid", "birth", "age_secs", "observed_at")):
            conflicts.add(key)

    reports = []
    for key, item in unique.items():
        if key in conflicts:
            continue
        rows = con.execute("""
            SELECT s.name, s.generation, s.instance_id, s.state, s.deadline_at, ir.issued_at, a.role,
                   a.parent_instance_id, a.state AS link_state, a.closed_at,
                   n.task_id, n.owner_instance, n.payload, ir.canonical_bytes
            FROM supervisor_identity i
            JOIN spawn_commands s ON s.issuer_scope=i.issuer_scope AND s.operation_kind='spawn'
                 AND s.command_id=?
            JOIN idempotency_records ir ON ir.issuer_scope=s.issuer_scope
                 AND ir.operation_kind=s.operation_kind AND ir.idempotency_key=s.command_id
                 AND ir.state='terminal' AND ir.public_result_kind='accepted'
            LEFT JOIN agent_links a ON a.child_instance_id=s.instance_id
            LEFT JOIN native_delegations n ON n.task_id=a.delegation_id
            WHERE i.singleton=1 AND s.issue_kind='connected' LIMIT 2
        """, (item["command_id"],)).fetchall()
        if len(rows) != 1:
            continue
        r = rows[0]
        if (r["role"] != "native_delegate" or r["link_state"] != "closed"
                or r["state"] != "connected" or r["generation"] != item["generation"]
                or r["instance_id"] != item["instance_id"] or not r["payload"]):
            continue
        try:
            t = json.loads(r["payload"])
            # Le reçu d'origine reste distinct du titulaire actuel après transfert.
            order = json.loads(r["canonical_bytes"])
            ownership = order["ownership"]
            remote = t.get("remote_placement")
            if not (order["command_id"] == item["command_id"] and ownership["role"] == r["role"]
                    and order["requested_name"] == r["name"]
                    and type(order["issued_at"]) is int and order["issued_at"] == r["issued_at"]
                    and type(order["deadline_at"]) is int and order["deadline_at"] == r["deadline_at"]
                    and ownership["parent_instance_id"] == t["origin_owner_instance"]
                    and ownership["delegation_id"] == r["task_id"]
                    and json.dumps(order.get("remote_placement"), sort_keys=True) == json.dumps(remote, sort_keys=True)):
                continue
            if machine is None:
                if remote is not None:
                    continue
            elif (not machine or not remote or remote.get("machine_id") != machine
                  or not all(isinstance(remote.get(k), str) and remote[k].strip() for k in ("project_id", "worker_id"))
                  or not all(type(remote.get(k)) is int and remote[k] > 0
                             for k in ("mapping_revision", "provisioning_revision"))):
                continue
            if not all(isinstance(t.get(k), str) and t[k].strip() for k in
                       ("owner", "owner_instance", "origin_owner_instance", "task_id", "child")):
                continue
            observed = item["observed_at"]
            born = observed - item["age_secs"]
            if not (all(type(v) is int and 0 < v <= observed for v in
                        (t.get("started_at"), t.get("completed_at"), r["closed_at"]))
                    and t["started_at"] <= t["completed_at"]
                    # L'échéance du lancement encadre la naissance, jamais la durée du calcul.
                    and 0 < r["issued_at"] <= born <= min(r["deadline_at"], t["completed_at"], r["closed_at"])
                    and type(t.get("mission_deadline_at")) is int
                    and all(t.get(k) is None or (type(t[k]) is int and 0 < t[k] <= observed)
                            for k in ("mission_deadline_at", "idle_deadline_at"))):
                continue
            if not (t.get("task_id") == r["task_id"] and t.get("owner_instance") == r["owner_instance"]
                    and r["parent_instance_id"] in (t["owner_instance"], t.get("origin_owner_instance"))
                    and t["child_instance"] == r["instance_id"] and t["child"] == r["name"]
                    and t["state"] in ("failed", "cancelled", "result_available")
                    and t["cleanup_done"] is True):
                continue
            reports.append(dict(machine=machine, command=key, generation=r["generation"],
                                task=r["task_id"], owner=t["owner"], age_secs=item["age_secs"]))
        except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
            continue
    return reports


def command_review(con, root, now):
    """Canal de lecture du rapport. Ne jamais le confondre avec une demande de réveil."""
    if not _observation_supported():
        return {"status": "unsupported", "reports": []}
    try:
        records = managed_observations(root, now)
        return {"status": "checked", "reports": closed_command_reports(con, records, now)}
    except (OSError, sqlite3.Error, ValueError):
        return {"status": "unavailable", "reports": []}


def worker_command_review(db_path, machine, source, now):
    """Le transport authentifié choisit le poste, jamais le contenu du relevé."""
    data = source.read(1024 * 1024 + 1)
    if len(data) > 1024 * 1024:
        raise ValueError("Relevé de commandes trop volumineux")
    entries = json.loads(data)
    if not isinstance(entries, list) or len(entries) > 4096 or not machine.strip():
        raise ValueError("Relevé de commandes invalide")
    with contextlib.closing(connect_readonly(db_path)) as con:
        return closed_command_reports(con, entries, now, machine)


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
        # Sur Unix, total inclut les blocs réservés au système, free les exclut.
        # Comme df, mesurer la pression sur les blocs accessibles au service.
        free = max(0, usage.free)
        used_pct = 100.0 if not free else 100.0 * usage.used / (usage.used + free)
        free_gib = free / (1024 ** 3)
        if used_pct < warn_pct:
            continue
        tier = int(used_pct // 5) * 5
        severity = "urgent" if used_pct >= crit_pct else "blocking"
        anomalies.append(
            {
                "key": f"disk:{target}:{tier}",
                "kind": "disk_pressure",
                "severity": severity,
                "title": f"Pression disque {target} ({used_pct:.1f}%)",
                "references": [],
                "summary": (
                    f"Occupation sur {target} hors réserve système ({used_pct:.1f}%, "
                    f"{free_gib:.2f} Gio disponibles pour le service)."
                ),
            }
        )
    return anomalies


_IN_FLIGHT_RE = re.compile(r"\b(?:in_flight|en[ _]vol|dispatching)\b", re.I)
_UUID_RE = re.compile(r"\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b", re.I)
_WAIT_REF_RE = re.compile(
    rf"\b(par|de|parent|destinataire|coordinateur|delivery_id|livraison)\s*[:=]?\s*({_UUID_RE.pattern})",
    re.I,
)
_WAIT_DURATION = (
    r"(?:\d+|une?|deux|trois|quatre|cinq|six|sept|huit|neuf|dix|onze|douze|treize|quatorze)"
    r" (?:s|secondes?|min|minutes?)"
)
# Un passage supplémentaire du minuteur (5 min, avec décalage et tolérance).
_WAIT_RECHECK_SECS = 6 * 60
_MAX_WAIT_MESSAGES = 16


def _short_wait_verified(
    con: sqlite3.Connection, report: sqlite3.Row, body: str, now: int, stuck_secs: int,
    live_agents: dict[str, dict[str, str]] | None,
) -> bool:
    """Recontrôler au prochain passage toute attente courte d'un destinataire occupé."""
    note = body.casefold()
    # Le récit délimite la question. Seuls les reçus peuvent y répondre.
    states = [state.replace(" ", "_") for state in _IN_FLIGHT_RE.findall(note)]
    references = _UUID_RE.findall(note)
    ids = re.findall(r"\bmcp-[\w-]+", body)
    labels = _WAIT_REF_RE.findall(note)
    deliveries = [ref for label, ref in labels if label in ("delivery_id", "livraison")]
    # L'ordre de citation du journal et du reçu ne prouve pas l'ordre des lectures.
    # Exiger un état de chaque source et une seule paire message/remise vérifiée plus bas.
    ledger_echo = (
        len(states) == 2 and set(states) == {"in_flight", "en_vol"}
        and len(ids) == len(deliveries) == 1
        and len(re.findall(r"\b(?:delivery_id|livraison)\b", note)) == 1
        and any(re.search(r"\b(?:bridget_ledger|journal)\b", clause)
                and re.search(r"\ben[ _]vol\b", clause) for clause in re.split(r"[.!?;]", note))
        and not re.search(r"\b(?:autre|second|deuxième) (?:envoi|avis|message)\b", note)
    )
    if not (
        (len(states) == 1 or ledger_echo)
        and re.search(r"\b(?:sans réponse attendue|(?:messages?|avis) (?:d[’']avancement|de progression)"
                      r"|(?:avancement|progression) mcp-)", note)
        and re.search(r"\b(?:parent|destinataire|coordinateur) (?:(?:est|apparaît|semble) )?"
                      r"(?:occupé|connecté)\b", note)
        and not set(re.findall(r"\bbridget_\w+", note)) - {"bridget_send", "bridget_ledger"}
    ):
        return False
    parts = re.split(
        r"\b(?:aucune perte établie|perte non établie|aucun refus ni perte avérée|"
        r"sans refus explicite ni preuve de perte|sans preuve de perte ni de panne)\b", note,
    )
    if len(parts) != 2 or not re.fullmatch(
        rf"(?:, délai d[’']accusé (?:supérieur à |de )?{_WAIT_DURATION}"
        r"(?: pour un avis demandé immédiatement)?)?\.?"
        r"(?: aucun nouvel envoi(?: de cet avis)?\.?| signalement du délai de confirmation uniquement\.?)?",
        parts[1],
    ):
        return False
    if _SILENT_INCIDENT_MARKER_RE.search(parts[0]) or re.search(
        r"bloqu|blocage|perte|perdu|expir|dépass|manqu|urgent|refus|régression|"
        r"non (?:reçu|livré|remis)|pas reçu|unknown|ind.termin|orphelin|contradiction|"
        r"disparu|doublon|interrompu|répét|récidive|fin (?:du|de|de son) tour|"
        r"tour (?:suivant|terminé)|nouveau tour|\breply\s*[:=]\s*true\b|[?]|[a-z]+_failed|"
        r"disponible|déconnecté|hors ligne|(?:pas|plus|non) (?:occupé|connecté)|"
        r"(?<!sans )réponse attendue|(?:travail|tour) arrêté|"
        r"aucun (?:avancement|progrès)|sans (?:avancement|progression)|à l[’']arrêt",
        parts[0],
    ):
        return False

    if not references or len(set(references)) != len(references):
        return False
    by_delivery = not ids
    if by_delivery:
        # Une liste de remises peut suffire sans clés client. Exiger une liste
        # complète, sans interpréter comme remise un identifiant de tâche ou d'agent.
        count = re.search(r"\b(un|deux|\d{1,2}) envois? bridget_send\b", note)
        if not count or {"un": "1", "deux": "2"}.get(count[1], count[1]) != str(len(references)):
            return False
        entry = rf"{_UUID_RE.pattern}(?: à \d{{1,2}} h \d{{1,2}} min \d{{1,2}} s(?: utc)?)?"
        listing = re.search(
            rf"\bremises? ({entry}(?:(?:, | et ){entry})*)\.", note
        )
        if not listing or _UUID_RE.findall(listing[1]) != references:
            return False
        ids = references
    if (not 1 <= len(ids) <= _MAX_WAIT_MESSAGES or len(set(ids)) != len(ids)
            or report["id"] in ids or report["ts"] > now):
        return False

    # Une seule ligne par référence, tous périmètres confondus.
    column = "delivery_id" if by_delivery else "idempotency_key"
    try:
        rows = con.execute(
            """
            SELECT d.idempotency_key, d.delivery_id, d.message_bytes, d.recipient_agent, i.issued_at,
                   (l.sender = :sender AND i.issued_at <= l.ts AND l.ts <= :reported) AS linked,
                   (d.phase = 'acked'
                    AND i.state = 'terminal' AND i.public_result_kind = 'accepted'
                    AND d.acked_at BETWEEN l.ts AND :now AND d.acked_at - i.issued_at < :limit_s) AS confirmed,
                   (d.phase = 'dispatching' AND d.acked_at IS NULL
                    AND i.state = 'dispatching' AND i.public_result_kind IS NULL
                    AND d.expires_at > :now AND i.expires_at > :now
                    AND :now - i.issued_at < :limit_s) AS pending
            FROM (
                SELECT * FROM send_deliveries
                WHERE :by_delivery AND operation_kind = 'send'
                  AND delivery_id IN (SELECT value FROM json_each(:ids))
                UNION ALL
                SELECT * FROM send_deliveries
                WHERE NOT :by_delivery AND operation_kind = 'send'
                  AND idempotency_key IN (SELECT value FROM json_each(:ids))
            ) d
            LEFT JOIN idempotency_records i USING (issuer_scope, operation_kind, idempotency_key)
            LEFT JOIN ledger l ON l.id = d.idempotency_key AND l.target = d.recipient_agent
            LIMIT :max_rows
            """,
            dict(sender=report["sender"], reported=report["ts"], now=now, limit_s=stuck_secs,
                 by_delivery=by_delivery, ids=json.dumps(ids), max_rows=len(ids) + 1),
        ).fetchall()
        if len(rows) != len(ids) or {row[column] for row in rows} != set(ids):
            return False
        # L'heure d'émission appartient au reçu, pas à l'écriture du journal.
        # Une date citée pour plusieurs envois reste ambiguë.
        if "issued_at" in note:
            dates = re.findall(r"\bissued_at\s*[:=]?\s*(\d+)\b(?![.,]\d)", note)
            if len(rows) != 1 or note.count("issued_at") != 1 or dates != [str(rows[0]["issued_at"])]:
                return False
        parent = rows[0]["recipient_agent"]
        busy = (live_agents or {}).get(parent, {}).get("state") in ACTIVE_BUSY_STATES
        for row in rows:
            if not row["linked"] or row["recipient_agent"] != parent or row["idempotency_key"] == report["id"]:
                return False
            if not row["confirmed"] and not (busy and row["pending"]):
                return False
            msg = json.loads(row["message_bytes"])
            if not (isinstance(msg, dict) and msg.get("reply") is False
                    and msg.get("id") == row["idempotency_key"]
                    and msg.get("from") == report["sender"] and msg.get("to") == parent):
                return False
    except (sqlite3.Error, TypeError, ValueError, RecursionError):
        return False

    if by_delivery:
        return True
    # Chaque identifiant cité doit correspondre au rôle annoncé, sans UUID résiduel.
    if [ref for _, ref in labels] != references:
        return False
    for label, ref in labels:
        if label in ("par", "de") and ref != report["sender"]:
            return False
        if label in ("parent", "destinataire", "coordinateur") and ref != parent:
            return False
    if not deliveries:
        return (references == [parent] and labels[0][0] in ("parent", "destinataire", "coordinateur")
                and not re.search(r"\b(?:delivery_id|livraison)\b", note))
    return set(deliveries) == {row["delivery_id"] for row in rows}


# Une mention d'erreur de recopie peut conclure un échange. Le texte doit
# se limiter au bilan de lecture, sans autre demande, et le reçu doit concorder.
_READ_RECOVERY_RE = re.compile(
    r"(?:inc-\d{8}-[0-9a-f]{8} *: *)?(?:merci pour l['’]autopsie, )?"
    r"erreur de recopie (?:des (?:deux derniers |[a-z]+ )?groupes )?du (?:receipt|reçu) not[eé]e\. "
    rf"reprise (?:d[eé]j[àa] )?effectu[eé]e et v[eé]rifi[eé]e sur (?P<thread>{_UUID_RE.pattern})"
    r"(?: avec le (?:receipt|reçu) exact(?: en entier)?)? *: *"
    r"acked_seq(?: atteint)? *= *(?P<seq>[1-9][0-9]{0,17}) \(status=acknowledged\)\. "
    r"clos(?: c[oô]t[eé] [\w-]+)?\.?",
    re.I,
)


def _read_recovery_verified(con: sqlite3.Connection, report: sqlite3.Row, body: str) -> bool:
    match = _READ_RECOVERY_RE.fullmatch(body)
    if not match:
        return False
    try:
        row = con.execute(
            "SELECT acked_seq, last_ack_through_seq FROM discussion_members "
            "WHERE thread_id = ? AND agent_id = ?",
            (match["thread"].lower(), report["sender"]),
        ).fetchone()
    except sqlite3.Error:
        return False
    seq = int(match["seq"])
    return row is not None and row[0] == row[1] == seq


# Le texte borne les bilans sans demande résiduelle. Les preuves viennent du registre des envois.
_SEND_KEY = r"mcp-\d+-[0-9a-f]+-\d+"

# Accepter uniquement un bilan clos. Les mots « accepted » seuls ne suffisent jamais.
_RECEIPT_CHECK_RE = re.compile(
    rf"(?:[\w.-]{{1,60}}, \d{{1,2}}/\d{{1,2}}\. )?Contrôle du reçu (?P<first>{_SEND_KEY}) : "
    r"-32602 lors d['’]un appel sans corps de ma part, puis accepted avec le corps exact\. "
    rf"(?:Pour (?P<second>{_SEND_KEY}) le fragment du journal contient le préfixe de (?P<kind>décision|blocage)\. "
    r"Sa réutilisation comme corps avec urgent renvoie envelope_mismatch\. "
    r"Rejeu du corps original sans préfixe : accepted\. )?Aucun défaut de livraison établi\.?"
)


def _receipt_check_verified(con, report, match, now):
    keys = [match["first"]]
    if match["second"]:
        if match["second"] == match["first"]:
            return False
        keys.append(match["second"])
    try:
        for key in keys:
            # Aucune sélection préalable sur l'auteur ou l'état qui masquerait une collision.
            rows = con.execute("""
                SELECT d.phase,d.acked_at,d.recipient_agent,d.message_bytes,
                       r.state,r.public_result_kind,r.issued_at,l.sender,l.target,l.ts,l.body
                FROM send_deliveries d
                LEFT JOIN idempotency_records r USING(issuer_scope,operation_kind,idempotency_key)
                LEFT JOIN ledger l ON l.id=d.idempotency_key
                WHERE d.operation_kind='send' AND d.idempotency_key=? LIMIT 2
            """, (key,)).fetchall()
            if len(rows) != 1:
                return False
            row = rows[0]
            msg = json.loads(row["message_bytes"])
            if not (row["phase"] == "acked" and row["state"] == "terminal"
                    and row["public_result_kind"] == "accepted"
                    and 0 < row["issued_at"] == row["ts"] <= row["acked_at"] <= report["ts"] <= now
                    and msg.get("id") == key and msg.get("body") == row["body"] and row["body"]
                    and msg.get("from") == row["sender"] == report["sender"]
                    and msg.get("to") == row["target"] == row["recipient_agent"] != row["sender"]):
                return False
            if key == match["second"]:
                ref = "urgent:decision" if match["kind"] == "décision" else "urgent:blocker"
                title, sep, body = row["body"].partition("]\n\n")
                if not (msg.get("references") == [ref] and msg.get("reply") is False
                        and title.startswith("[" + match["kind"].upper() + " : ")
                        and sep and body and not body.startswith(("[DÉCISION : ", "[BLOCAGE : "))):
                    return False
        return True
    except (sqlite3.Error, TypeError, ValueError, AttributeError, RecursionError):
        return False


# Un délai de réponse consommé en file ne prouve ni lecture ni exécution.
# Ne classer que le constat clos de son propre auteur, sans demande jointe.
_EXPIRED_NOTICE_RE = re.compile(
    rf"(?:[\w.-]+, notification [0-9a-f]+\. )?La demande (?P<key>{_SEND_KEY}) à [\w.-]+ "
    r"a expiré en file avant injection, délai de réponse de (?P<seconds>[1-9]\d{0,8}) s, "
    r"horodatage initial (?P<issued>[1-9]\d{0,11})\. Relecture complète réussie dans le journal\. "
    r"(?P<suite>[\w'’ -]{1,120}) (?:a été confirmée?|ont été confirmée?s) par des échanges ultérieurs\. "
    r"Pas de doublon envoyé ni de blocage en cours\. Signalement factuel, sans panne établie\.?",
    re.I,
)


def _expired_notice_verified(con, report, match, now):
    key, issued, seconds = match["key"], int(match["issued"]), int(match["seconds"])
    deadline = issued + seconds
    if (_SILENT_STILL_OPEN_RE.search(match["suite"]) or _SILENT_INCIDENT_MARKER_RE.search(match["suite"])
            or not deadline <= report["ts"] <= now):
        return False
    try:
        # Chercher les collisions avant de sélectionner un auteur ou un état.
        rows = con.execute("""
            SELECT d.phase,d.acked_at,d.recipient_agent,d.message_bytes,
                   r.state,r.public_result_kind,r.public_result_category,r.issued_at,
                   l.sender,l.target,l.ts,l.body,t.state AS request_state,t.created_at,
                   t.deadline_at,t.completed_at
            FROM send_deliveries d
            LEFT JOIN idempotency_records r USING(issuer_scope,operation_kind,idempotency_key)
            LEFT JOIN ledger l ON l.id=d.idempotency_key
            LEFT JOIN tracked_requests t ON t.id=l.id AND t.sender=l.sender AND t.target=l.target
            WHERE d.operation_kind='send' AND d.idempotency_key=? LIMIT 2
        """, (key,)).fetchall()
        if len(rows) != 1:
            return False
        row = rows[0]
        msg = json.loads(row["message_bytes"])
        if not (row["phase"] == "cancelled" and row["acked_at"] is None
                and row["state"] == "terminal" and row["public_result_kind"] == "rejected"
                and row["public_result_category"] == "expired_before_start"
                and row["request_state"] == "timed_out"
                and row["ts"] == row["issued_at"] == row["created_at"] == issued
                and row["deadline_at"] == deadline <= row["completed_at"] <= report["ts"]
                and msg.get("id") == key and msg.get("body") == row["body"]
                and msg.get("from") == row["sender"] == report["sender"]
                and msg.get("to") == row["target"] == row["recipient_agent"] != row["sender"]
                and msg.get("reply") is True and type(msg.get("reply_timeout")) is int
                and msg["reply_timeout"] == seconds
                and msg.get("_delivery_mode") == "queued_peer_busy"):
            return False
        # Le journal atteste un échange ultérieur. Seul l'auteur en atteste le résultat.
        return con.execute("""
            SELECT 1 FROM ledger WHERE sender=? AND target=? AND ts>? AND ts<=? LIMIT 1
        """, (row["target"], row["sender"], row["completed_at"], report["ts"])).fetchone() is not None
    except (sqlite3.Error, TypeError, ValueError, AttributeError, RecursionError):
        return False


_CROSS_RECOVERY_RE = re.compile(
    rf"(?:envoi (?P<initial>{_SEND_KEY}) au pilote [\w-]+ refusé avec cross_project_reason_required "
    rf"\([\w.-]+ vers [\w.-]+\)\. nouvel envoi motivé (?P<corrected>{_SEND_KEY}) admis\. "
    r"résolu, aucune intervention demandée|"
    rf"(?:mission [0-9a-f-]+\. )?refus déterministe cross_project_reason_required pour (?P<prior>{_SEND_KEY}) "
    r"du projet [\w.-]+ vers le pilote [\w-]+ du projet [\w.-]+\. "
    r"nouvelle demande avec motif admise en file\. aucun blocage restant)\.?",
    re.I,
)


def _cross_recovery_verified(con, report, match, now, stuck_secs, live_agents):
    """Refus définitif sans remise, suivi du même envoi motivé, avec nouvelle clé."""
    old = match["initial"] or match["prior"]
    if report["ts"] > now:
        return False
    # Sans clé de correction citée, même processus et une seule remise candidate.
    pattern = match["corrected"] or old.rsplit("-", 2)[0] + "-*"
    try:
        # Chercher depuis les messages de cet auteur, pas dans toutes les clés du parc.
        rows = con.execute("""
            SELECT l.target, l.body, d.message_bytes, d.phase, d.acked_at, d.expires_at,
                   i.issuer_scope, i.idempotency_key, i.state, i.public_result_kind, i.issued_at,
                   i.canonical_bytes, prev.canonical_bytes AS original, prev.issued_at AS refused_at
            FROM ledger l
            JOIN send_deliveries d ON d.idempotency_key=l.id AND d.recipient_agent=l.target
            JOIN idempotency_records i USING (issuer_scope, operation_kind, idempotency_key)
            JOIN idempotency_records prev ON prev.issuer_scope=i.issuer_scope
              AND prev.operation_kind='send' AND prev.idempotency_key=:old
            WHERE l.sender=:sender AND l.ts BETWEEN :since AND :reported
              AND l.id GLOB :pattern AND l.id<>:report AND d.operation_kind='send'
              AND prev.state='terminal' AND prev.public_result_kind='rejected'
              AND prev.public_result_category='cross_project_reason_required'
              AND prev.issued_at<=i.issued_at AND i.issued_at<=l.ts AND i.expires_at>:now
              AND NOT EXISTS (SELECT 1 FROM send_deliveries p WHERE p.issuer_scope=i.issuer_scope
                              AND p.operation_kind='send' AND p.idempotency_key=:old)
            LIMIT 2
        """, dict(old=old, sender=report["sender"], report=report["id"], reported=report["ts"],
                  since=report["ts"] - stuck_secs, now=now, pattern=pattern)).fetchall()
        if len(rows) != 1:
            return False
        row = rows[0]
        msg = json.loads(row["message_bytes"])
        if not (isinstance(msg, dict) and msg.get("reply") is False
                and msg.get("from") == report["sender"] and msg.get("to") == row["target"]
                and msg.get("id") == row["idempotency_key"] and msg.get("body") == row["body"]
                and isinstance(msg.get("cross_project_reason"), str) and msg["cross_project_reason"].strip()):
            return False

        # canonical_send v1 : comparer les octets opaques entre la clé et la date.
        # Aucun décodage du contenu. Tout changement de format conserve l'alerte.
        def field(value):
            return len(value).to_bytes(8, "big") + value

        def prefix(key):
            return b"bridget/client-send/v1\0" + field(row["issuer_scope"].encode()) + field(key.encode())

        original = row["original"]
        stamp = field(row["refused_at"].to_bytes(8, "big"))
        if not (original.startswith(prefix(old) + field(row["target"].encode()) + field(row["body"].encode()))
                and original.endswith(stamp)):
            return False
        expected = (prefix(row["idempotency_key"]) + original[len(prefix(old)):-len(stamp)]
                    + field(row["issued_at"].to_bytes(8, "big")) + b"bridget/cross-project/v1\0"
                    + field(msg["cross_project_reason"].encode()))
        if row["canonical_bytes"] != expected:
            return False
        if row["phase"] == "acked":
            return (row["state"] == "terminal" and row["public_result_kind"] == "accepted"
                    and row["issued_at"] <= row["acked_at"] <= now
                    and row["acked_at"] - row["issued_at"] < stuck_secs)
        return (row["phase"] == row["state"] == "dispatching" and row["acked_at"] is None
                and row["public_result_kind"] is None and row["expires_at"] > now
                and now - row["issued_at"] < stuck_secs and msg.get("_delivery_mode") == "queued_peer_busy"
                and (live_agents or {}).get(row["target"], {}).get("state") in ACTIVE_BUSY_STATES)
    except (sqlite3.Error, TypeError, ValueError, AttributeError, OverflowError, RecursionError):
        return False


def detect_silent_maintainer_reports(
    con: sqlite3.Connection,
    maintainer_id: str | None,
    now: int,
    window_secs: int = DEFAULT_WINDOW_SECS,
    stuck_secs: int = DEFAULT_STUCK_DISPATCH_SECS,
    live_agents: dict[str, dict[str, str]] | None = None,
) -> list[dict[str, Any]]:
    """Rattrape les signalements envoyes au mainteneur en intent=information (dans ledger sans send_deliveries)."""
    if not (
        maintainer_id
        and table_exists(con, "ledger")
        and table_exists(con, "send_deliveries")
    ):
        return []
    since = now - window_secs
    # Une attente signalée tôt peut sortir de la fenêtre entre deux passages,
    # juste avant le contrôle du seuil. Les nouveaux signalements restent prioritaires.
    recheck_since = min(since, now - stuck_secs - _WAIT_RECHECK_SECS)
    rows = con.execute(
        """
        SELECT l.id, l.ts, l.sender, l.body,
               EXISTS (
                   SELECT 1 FROM ledger q
                   WHERE q.sender = l.target
                     AND q.target = l.sender
                     AND q.ts <= l.ts
                     AND q.ts >= l.ts - ?
               ) AS recent_maint_contact
        FROM ledger l
        WHERE l.target = ?
          AND l.sender != ?
          AND l.ts >= ?
          AND NOT EXISTS (
              SELECT 1 FROM send_deliveries d
              WHERE d.recipient_agent = l.target
                AND d.idempotency_key = l.id
          )
          AND NOT EXISTS (
              SELECT 1 FROM ledger r
              WHERE r.sender = l.target
                AND r.target = l.sender
                AND r.ts > l.ts
          )
        ORDER BY (l.ts < ?), l.ts ASC
        LIMIT 50
        """,
        (SILENT_RECENT_CONTACT_SECS, maintainer_id, maintainer_id, recheck_since, since),
    ).fetchall()
    anomalies: list[dict[str, Any]] = []
    for row in rows:
        body = " ".join(str(row["body"] or "").strip().split())
        recovery = _CROSS_RECOVERY_RE.fullmatch(body)
        if not body or (row["ts"] < since and not recovery and not _IN_FLIGHT_RE.search(body)):
            continue
        msg_id = str(row["id"])
        # 1) Les reponses automatiques du pont T3 (t3code::reply_id "t3-<uuid>" ou
        #    prefixe canonique "↪ Réponse à ") passent par WrapperToDaemon::Send (V1) :
        #    elles reveillent deja le destinataire en direct sans ligne send_deliveries.
        if _T3_RELAY_REPLY_ID_RE.match(msg_id) or body.startswith(_T3_RELAY_PREFIX):
            continue
        # 1b) Avis automatiques d'actualisation ou de rétablissement de liaison émis
        #     par Bridget sous sender="human" pendant un déploiement : jamais un
        #     signalement silencieux à traiter en incident blocking.
        if str(row["sender"]) == "human" and _MAINTENANCE_LINK_NOTICE_RE.fullmatch(body):
            continue
        # 2) Une remise peut être acquittée ou encore attendre la fin du tour.
        if check := _RECEIPT_CHECK_RE.fullmatch(body):
            if _receipt_check_verified(con, row, check, now):
                continue
        elif expired := _EXPIRED_NOTICE_RE.fullmatch(body):
            if _expired_notice_verified(con, row, expired, now):
                continue
        elif recovery:
            if _cross_recovery_verified(con, row, recovery, now, stuck_secs, live_agents):
                continue
        elif _IN_FLIGHT_RE.search(body):
            if _short_wait_verified(con, row, body, now, stuck_secs, live_agents):
                continue
        elif row["recent_maint_contact"] and _read_recovery_verified(con, row, body):
            continue
        # 3) Un avis purement informatif (ex. "Info Kairn : deploye en prod" ou
        #    reponse normale a un echange recent initie par le mainteneur) sans aucun
        #    marqueur d'incident/erreur respecte le contrat intent=information (0 reveil).
        elif not _SILENT_INCIDENT_MARKER_RE.search(_THANKS_FOR_REPORT_RE.sub("", body)) and (
            bool(row["recent_maint_contact"]) or _BENIGN_INFO_HEADER_RE.match(body)
        ):
            continue
        elif (
            row["recent_maint_contact"]
            and _SILENT_SELF_FIXED_RE.search(body)
            and not _SILENT_STILL_OPEN_RE.search(body)
        ):
            continue
        excerpt = body[:220] + ("..." if len(body) > 220 else "")
        sender = str(row["sender"])
        anomalies.append(
            {
                "key": f"silent_report:{msg_id}",
                "kind": "silent_maintainer_report",
                "severity": "info" if _SILENT_NON_BLOCKING_RE.search(body) else "blocking",
                "title": f"Signalement silencieux recu dans ledger ({msg_id})",
                "references": [msg_id],
                "summary": (
                    f"Message envoye sans reveil au mainteneur par {sender} (id={msg_id}) : {excerpt}"
                ),
            }
        )
        if len(anomalies) >= 10:
            break
    return anomalies


def format_wake_message(
    to_wake: list[dict[str, Any]],
    build_id: str,
    host: str,
    now: int,
) -> str:
    ts = datetime.fromtimestamp(now, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    lines = [
        f"Sentinelle proactive Bridget (0 jeton LLM) sur {host} :",
        f"- Build actif : {build_id}",
        f"- Heure UTC : {ts}",
        f"- Incidents a prendre en charge : {len(to_wake)}",
    ]
    # Une mention libre aide le mainteneur mais ne change jamais le réveil.
    try:
        catalog = _load_sibling("incident-rules.py", "bridget_incident_rules")
        rules = catalog.load()
    except (OSError, ValueError, ImportError, SyntaxError):
        rules = {}
    for item in to_wake:
        inc = item["incident"]
        reg_tag = " [REGRESSION]" if inc.get("is_regression") else ""
        lines.append(
            f"- [{inc['incident_id']}] [{inc['severity']}]{reg_tag} {inc['summary']}"
        )
        if rules and inc.get("signature", "").startswith("silent_report:"):
            codes = catalog.mentions(rules, inc["summary"])
            if codes:
                lines.append("Pistes du catalogue à vérifier • " + ", ".join(codes[:4]))
                if len(codes) == 1:
                    advice = [r for (code, _), r in rules.items() if code == codes[0]]
                    if len(advice) == 1:
                        lines.append("Conseil à confirmer selon le contexte. " + advice[0]["message"])
    ids_hint = " ".join(item["incident"]["incident_id"] for item in to_wake)
    lines.append(
        "Prise en charge anti-spam : declarer le debut d'intervention avec "
        f"`ssh cartae 'python3 /home/moi/10.Scripts/64.bridget/scripts/incident-registry.py claim --id <ID> --owner mainteneur-bridget'` "
        f"(IDs : {ids_hint}), puis `fixed-on-main` ou `resolve` ou `dismiss`."
    )
    return "\n".join(lines)


def undelivered_incidents(reg: Any, reg_con: sqlite3.Connection, now: int) -> list[dict[str, Any]]:
    """Incidents ouverts des sept derniers jours, jamais remis ni pris en charge."""
    rows = reg_con.execute(
        "SELECT * FROM incidents WHERE status = 'open' AND wake_count = 0 AND owner_agent IS NULL "
        "AND created_at >= ? ORDER BY created_at LIMIT 10",
        (now - 7 * 86400,),
    ).fetchall()
    return [reg._row_to_dict(row) for row in rows]


def run_sentinel(
    db_path: Path,
    incidents_db_path: Path,
    bridget_bin: str,
    now: int | None = None,
    window_secs: int = DEFAULT_WINDOW_SECS,
    stuck_secs: int = DEFAULT_STUCK_DISPATCH_SECS,
    min_refusals: int = DEFAULT_MIN_REFUSALS,
    disk_warn_pct: float = DEFAULT_DISK_WARN_PCT,
    disk_crit_pct: float = DEFAULT_DISK_CRIT_PCT,
    disk_paths: list[Path] | None = None,
    send: bool = False,
    allow_autostart: bool = True,
    project_root: Path | None = None,
    host: str | None = None,
    live_agents: dict[str, dict[str, str]] | None = None,
) -> dict[str, Any]:
    now_ts = int(time.time()) if now is None else int(now)
    host_name = host or os.uname().nodename
    reg = _load_registry_module()
    wake_mod = _load_sibling("maintainer-wake.py", "bridget_maintainer_wake")

    con = connect_readonly(db_path)
    reg_con = reg.connect_db(incidents_db_path)
    try:
        build_id = detect_build_id(con, bridget_bin=bridget_bin)
        maintainer = find_bridget_maintainer(con)
        resolved_live = live_agents if live_agents is not None else fetch_live_agent_states(bridget_bin)
        require_live_for_stuck = bool(bridget_bin and Path(bridget_bin).is_file())
        anomalies: list[dict[str, Any]] = []
        anomalies.extend(detect_repeated_refusals(con, now_ts, window_secs=window_secs, min_count=min_refusals))
        anomalies.extend(detect_prepare_failures(con, now_ts, window_secs=window_secs))
        progressing: list[dict[str, Any]] = []
        anomalies.extend(
            detect_stuck_dispatching(
                con,
                now_ts,
                stuck_secs=stuck_secs,
                live_agents=resolved_live,
                require_live=require_live_for_stuck,
                progressing=progressing,
                confirm_queued=send,
            )
        )
        anomalies.extend(
            detect_silent_maintainer_reports(
                con,
                maintainer.get("agent_id"),
                now_ts,
                window_secs=window_secs,
                stuck_secs=stuck_secs,
                live_agents=resolved_live,
            )
        )

        check_paths = disk_paths if disk_paths is not None else [Path("/"), db_path.expanduser().parent]
        anomalies.extend(detect_disk_pressure(check_paths, warn_pct=disk_warn_pct, crit_pct=disk_crit_pct))

        to_wake: list[dict[str, Any]] = []
        suppressed: list[dict[str, Any]] = []
        for item in anomalies:
            if send:
                outcome = reg.report_incident(
                    reg_con,
                    signature=item["key"],
                    build_id=build_id,
                    title=item["title"],
                    summary=item["summary"],
                    severity=item["severity"],
                    reporter="incident-sentinel",
                    references=item.get("references") or [],
                    now=now_ts,
                )
            else:
                # Mode dry-run : simule sans muter la base incidents.db
                paused, _ = reg.is_paused(reg_con)
                existing = reg_con.execute(
                    "SELECT * FROM incidents WHERE signature = ? AND build_id = ?",
                    (item["key"], build_id),
                ).fetchone()
                if existing is None:
                    outcome = {
                        "action": "opened_dry_run",
                        "should_wake": not paused,
                        "reason": "paused" if paused else "new_incident",
                        "incident": {
                            "incident_id": "inc-dryrun",
                            "signature": item["key"],
                            "build_id": build_id,
                            "status": "open",
                            "severity": item["severity"],
                            "title": item["title"],
                            "summary": item["summary"],
                            "is_regression": False,
                        },
                    }
                else:
                    inc_dict = reg._row_to_dict(existing)
                    should_w = (
                        inc_dict["status"] == "open"
                        and int(inc_dict.get("wake_count") or 0) == 0
                        and not paused
                    )
                    outcome = {
                        "action": "already_handled",
                        "should_wake": should_w,
                        "reason": inc_dict["status"],
                        "incident": inc_dict,
                    }

            if outcome.get("should_wake"):
                to_wake.append(outcome)
            else:
                suppressed.append(outcome)

        # Incidents ouverts pendant une absence du mainteneur : leur anomalie peut
        # avoir disparu depuis, et plus rien ne les lui signalerait.
        if maintainer.get("status") == "ok" and not reg.is_paused(reg_con)[0]:
            online, _ = wake_mod.is_maintainer_online(
                con, str(maintainer["agent_id"]), live_agents=resolved_live, bridget_bin=bridget_bin
            )
            if online:
                known = {x["incident"]["incident_id"] for x in to_wake}
                to_wake.extend(
                    {"action": "caught_up", "should_wake": True, "reason": "never_delivered", "incident": inc}
                    for inc in undelivered_incidents(reg, reg_con, now_ts)
                    if inc["incident_id"] not in known
                )
                caught = {x["incident"]["incident_id"] for x in to_wake}
                suppressed = [x for x in suppressed if (x.get("incident") or {}).get("incident_id") not in caught]

        report: dict[str, Any] = {
            "host": host_name,
            "now": now_ts,
            "build_id": build_id,
            "maintainer": maintainer,
            "detected_count": len(anomalies),
            "progressing_queues": progressing,
            "managed_commands": command_review(con, db_path.expanduser().parent / "managed", now_ts),
            "wake_count": len(to_wake),
            "suppressed_count": len(suppressed),
            "to_wake": to_wake,
            "suppressed": suppressed,
            "wake_result": None,
        }

        if not to_wake:
            return report

        message = format_wake_message(to_wake, build_id=build_id, host=host_name, now=now_ts)
        report["message"] = message
        if not send:
            return report

        if maintainer.get("status") != "ok" or not maintainer.get("agent_id"):
            report["wake_result"] = {
                "ok": False,
                "mode": "skipped",
                "reason": f"maintainer_{maintainer.get('status')}",
            }
            return report

        report["wake_result"] = wake_mod.wake_or_autostart(
            reg_con=reg_con,
            bridget_con=con,
            bridget_bin=bridget_bin,
            maintainer_id=str(maintainer["agent_id"]),
            incident_records=[x["incident"] for x in to_wake],
            message=message,
            build_id=build_id,
            project_root=project_root or Path(__file__).resolve().parent.parent,
            allow_autostart=allow_autostart,
            now=now_ts,
            live_agents=resolved_live,
        )
        return report
    finally:
        con.close()
        reg_con.close()


def _load_registry_module():
    return _load_sibling("incident-registry.py", "bridget_incident_registry")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    observations = parser.add_mutually_exclusive_group()
    observations.add_argument("--observe-worker-markers", type=Path,
                              help="Lire les marqueurs du worker Linux ou macOS sur place. Aucune action sur le maître.")
    observations.add_argument("--check-worker", help="Rapprocher le relevé reçu sur stdin du poste indiqué.")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB, help="Chemin de bridget.db (lecture seule)")
    parser.add_argument("--incidents-db", type=Path, default=DEFAULT_INCIDENTS_DB, help="Registre incidents.db")
    parser.add_argument(
        "--bridget-bin",
        default=shutil.which("bridget") or str(Path.home() / ".local" / "bin" / "bridget"),
        help="Binaire bridget local",
    )
    parser.add_argument("--project-root", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--window-secs", type=int, default=DEFAULT_WINDOW_SECS)
    parser.add_argument("--stuck-secs", type=int, default=DEFAULT_STUCK_DISPATCH_SECS)
    parser.add_argument("--min-refusals", type=int, default=DEFAULT_MIN_REFUSALS)
    parser.add_argument("--disk-warn-pct", type=float, default=DEFAULT_DISK_WARN_PCT)
    parser.add_argument("--disk-crit-pct", type=float, default=DEFAULT_DISK_CRIT_PCT)
    parser.add_argument("--now", type=int, default=None, help="Horodatage Unix optionnel (tests)")
    parser.add_argument("--send", action="store_true", help="Enregistrer et declencher le reveil borne")
    parser.add_argument("--dry-run", action="store_true", help="Analyser sans rien envoyer ni ecrire")
    parser.add_argument("--no-autostart", action="store_true", help="Ne pas demarrer le mainteneur s'il est hors ligne")
    parser.add_argument("--json", action="store_true", help="Sortie JSON")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.observe_worker_markers is not None or args.check_worker is not None:
        if args.send or args.now is not None:
            raise SystemExit("Un relevé distant utilise l’heure actuelle et interdit tout envoi.")
        now = int(time.time())
        if args.observe_worker_markers is not None:
            if not _observation_supported():
                raise SystemExit("Relevé indisponible sur ce système.")
            result = managed_observations(args.observe_worker_markers, now)
        else:
            result = worker_command_review(args.db, args.check_worker, sys.stdin.buffer, now)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    do_send = bool(args.send and not args.dry_run)
    report = run_sentinel(
        db_path=args.db,
        incidents_db_path=args.incidents_db,
        bridget_bin=args.bridget_bin,
        now=args.now,
        window_secs=args.window_secs,
        stuck_secs=args.stuck_secs,
        min_refusals=args.min_refusals,
        disk_warn_pct=args.disk_warn_pct,
        disk_crit_pct=args.disk_crit_pct,
        send=do_send,
        allow_autostart=not args.no_autostart,
        project_root=args.project_root,
    )
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(
            f"[incident-sentinel] host={report['host']} build={report['build_id']} "
            f"detected={report['detected_count']} to_wake={report['wake_count']} "
            f"suppressed={report['suppressed_count']} maintainer={report['maintainer']['status']}"
        )
        for entry in report["managed_commands"]["reports"]:
            print(f"  Mission close {entry['task']}, commande encore active depuis plus de six heures. "
                  "Vérifier sur le poste, aucun arrêt effectué.")
        for queue in report["progressing_queues"]:
            print(f"  File en progression pour {queue['recipient']}, {queue['waiting']} messages "
                  f"en retard, attente maximale {queue['max_age_minutes']} min.")
        for item in report["to_wake"]:
            inc = item["incident"]
            print(f"  - [{inc['incident_id']}] [{inc['severity']}] {inc['summary']}")
        if report.get("wake_result"):
            print(f"  wake_result={report['wake_result']}")
    wake_res = report.get("wake_result")
    if isinstance(wake_res, dict) and not wake_res.get("ok") and wake_res.get("mode") not in ("skipped", "autostart_blocked"):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
