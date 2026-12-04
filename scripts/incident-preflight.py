#!/usr/bin/env python3
"""Pre-tri local 0-jeton avant l'envoi d'un signalement d'incident Bridget.

Objectifs :
1. Filtrer les faux positifs frequents (message in_flight vers un agent occupe
   en long tour continu, file bridget queue vide depuis un BareClient R5).
2. Eviter les doublons sur le meme couple (code, build_id) dans une fenetre
   glissante configurable (6 h par defaut).
3. Choisir automatiquement le canal adapte (intent="queue" si bloquant,
   intent="information" si non bloquant) et formater un diagnostic factuel
   nettoye de tout motif de secret evident.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Any

DEFAULT_CACHE = Path.home() / ".cache" / "bridget-core" / "incident-preflight-sent.json"
DEFAULT_DEDUP_SECS = 6 * 3600
DEFAULT_BUSY_WAIT_SECS = 1800
ACTIVE_BUSY_STATES = {"busy", "working", "running", "in_turn", "streaming"}
IN_FLIGHT_TOKENS = ("in_flight", "dispatching", "delivery_delay", "message_lent", "pending_delivery")
QUEUE_EMPTY_TOKENS = ("queue_empty", "entries_empty", "bare_client", "file_vide")

SECRET_PATTERNS = (
    re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE),
    re.compile(r"\b(sk-[A-Za-z0-9_-]{12,})\b"),
    re.compile(r"\b(gh[pousr]_[A-Za-z0-9_]{16,})\b"),
    re.compile(r"\b(glpat-[A-Za-z0-9_-]{12,})\b"),
    re.compile(r"\b(rdm_[A-Za-z0-9_-]{12,})\b"),
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----"),
)


def redact_secrets(text: str) -> str:
    cleaned = str(text or "")
    cleaned = SECRET_PATTERNS[0].sub(r"\1[REDACTED]", cleaned)
    for pat in SECRET_PATTERNS[1:]:
        cleaned = pat.sub("[REDACTED]", cleaned)
    return cleaned


def detect_local_build_id(bridget_bin: str | None = None) -> str:
    binary = bridget_bin or shutil.which("bridget") or str(Path.home() / ".local" / "bin" / "bridget")
    try:
        proc = subprocess.run(
            [binary, "status", "--json"],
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
    return "unknown"


def load_cache(cache_path: Path) -> dict[str, Any]:
    if not cache_path.exists():
        return {"reported": {}}
    try:
        data = json.loads(cache_path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("reported"), dict):
            return data
    except (OSError, json.JSONDecodeError):
        pass
    return {"reported": {}}


def save_cache_atomic(cache_path: Path, cache: dict[str, Any], now: int, ttl_secs: int = 7 * 24 * 3600) -> None:
    reported = cache.get("reported") or {}
    pruned = {
        k: v
        for k, v in reported.items()
        if isinstance(v, (int, float)) and (now - int(v)) <= ttl_secs
    }
    payload = json.dumps({"reported": pruned, "updated_at": now}, ensure_ascii=False, indent=2) + "\n"
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".incident-preflight-", dir=cache_path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            os.fchmod(handle.fileno(), 0o600)
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, cache_path)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)


def normalize_code(code: str) -> str:
    return re.sub(r"\s+", "_", str(code or "unknown").strip().lower())


def evaluate_incident(
    *,
    project: str,
    code: str,
    action: str,
    summary: str,
    build_id: str,
    blocking: bool = False,
    task_id: str | None = None,
    graph_id: str | None = None,
    request_id: str | None = None,
    recipient_state: str | None = None,
    in_flight_secs: int | None = None,
    caller_kind: str | None = None,
    cache_path: Path = DEFAULT_CACHE,
    dedup_secs: int = DEFAULT_DEDUP_SECS,
    record: bool = False,
    now: int | None = None,
) -> dict[str, Any]:
    now_ts = int(time.time()) if now is None else int(now)
    norm_code = normalize_code(code)
    rec_state = str(recipient_state or "").strip().lower()
    caller = str(caller_kind or "").strip().lower()

    # 1. Faux positif : message in_flight vers un agent occupe en tour continu.
    if any(tok in norm_code for tok in IN_FLIGHT_TOKENS):
        if rec_state in ACTIVE_BUSY_STATES:
            return {
                "verdict": "false_positive",
                "reason": "recipient_busy_in_turn",
                "explanation": (
                    "Le destinataire est en plein tour continu (etat="
                    f"{rec_state}). Garder un message en dispatching/in_flight "
                    "jusqu'a la fin du tour est le comportement normal de Bridget."
                ),
                "next_action": "Attendre la fin du tour du destinataire puis relire le recu avant tout signalement.",
                "dedup_key": f"{norm_code}@{build_id}",
            }
        if in_flight_secs is not None and in_flight_secs < DEFAULT_BUSY_WAIT_SECS and rec_state not in {"idle", "connected", "disconnected", "offline"}:
            return {
                "verdict": "false_positive",
                "reason": "in_flight_too_early_without_recipient_state",
                "explanation": (
                    f"Attente de {in_flight_secs} s sans preuve que le destinataire est inactif. "
                    "Un tour long (ex. Antigravity ou Codex) peut durer plus de 30 min."
                ),
                "next_action": "Verifier l'etat reel du destinataire (bridget_who) avant d'ouvrir un signalement.",
                "dedup_key": f"{norm_code}@{build_id}",
            }

    # 2. Faux positif : file bridget queue vide depuis un BareClient (filtre R5 normal).
    if any(tok in norm_code for tok in QUEUE_EMPTY_TOKENS) and caller == "bare_client":
        return {
            "verdict": "false_positive",
            "reason": "bare_client_r5_filter",
            "explanation": (
                "La reponse entries: [] sur bridget queue depuis une CLI hors session "
                "(BareClient) est le filtrage de confidentialite R5 attendu."
            ),
            "next_action": "Ne pas signaler ; lire la file depuis une session d'agent attestee si necessaire.",
            "dedup_key": f"{norm_code}@{build_id}",
        }

    # 3. Deduplication locale par (code, build_id).
    dedup_key = f"{norm_code}@{build_id}"
    cache = load_cache(cache_path)
    last_reported = (cache.get("reported") or {}).get(dedup_key)
    if isinstance(last_reported, (int, float)) and (now_ts - int(last_reported)) < dedup_secs:
        age_min = (now_ts - int(last_reported)) // 60
        return {
            "verdict": "duplicate",
            "reason": "already_reported_on_build",
            "explanation": (
                f"Le couple ({norm_code}, build={build_id}) a deja ete signale "
                f"il y a {age_min} min (fenetre de deduplication : {dedup_secs // 60} min)."
            ),
            "next_action": "Conserver le recu existant et ne pas envoyer de doublon tant que build_id ne change pas.",
            "dedup_key": dedup_key,
        }

    # 4. Incident retenu : preparer un diagnostic structure et sobre.
    intent = "queue" if blocking else "information"
    ts_utc = datetime.fromtimestamp(now_ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    refs = []
    if request_id:
        refs.append(f"request_id={redact_secrets(request_id)}")
    if task_id:
        refs.append(f"task_id={redact_secrets(task_id)}")
    if graph_id:
        refs.append(f"graph_id={redact_secrets(graph_id)}")
    refs_line = ", ".join(refs) if refs else "aucune"

    safe_project = redact_secrets(project)
    safe_action = redact_secrets(action)
    safe_code = redact_secrets(code)
    safe_summary = redact_secrets(summary)
    impact_label = "bloquant (travail arrete)" if blocking else "non bloquant (travail poursuivi ou contourne)"

    report_lines = [
        "Signalement automatique Bridget :",
        f"- Projet : {safe_project}",
        f"- Build actif : {build_id}",
        f"- Heure UTC : {ts_utc}",
        f"- Action tentee : {safe_action}",
        f"- Code constate : {safe_code}",
        f"- References : {refs_line}",
        f"- Impact : {impact_label}",
        f"- Fait observe : {safe_summary}",
        "- Rejeu : aucun rejeu aveugle ni contournement applique.",
    ]
    report_body = "\n".join(report_lines)

    if record:
        cache.setdefault("reported", {})[dedup_key] = now_ts
        save_cache_atomic(cache_path, cache, now_ts)

    return {
        "verdict": "send",
        "recommended_intent": intent,
        "reply": False,
        "dedup_key": dedup_key,
        "recorded": bool(record),
        "report_body": report_body,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", required=True, help="Nom ou chemin absolu du projet appelant")
    parser.add_argument("--code", required=True, help="Code d'erreur ou symptome constate")
    parser.add_argument("--action", required=True, help="Action ou outil MCP tente")
    parser.add_argument("--summary", required=True, help="Fait observe en une phrase")
    parser.add_argument("--build-id", default=None, help="build_id actif (detecte automatiquement sinon)")
    parser.add_argument("--task-id", default=None)
    parser.add_argument("--graph-id", default=None)
    parser.add_argument("--request-id", default=None)
    parser.add_argument("--recipient-state", default=None, help="Etat connu du destinataire (ex. busy, connected)")
    parser.add_argument("--in-flight-secs", type=int, default=None, help="Duree d'attente en secondes")
    parser.add_argument("--caller-kind", default=None, help="Type d'appelant (ex. bare_client, agent)")
    parser.add_argument("--blocking", action="store_true", help="Indique un blocage actif du travail en cours")
    parser.add_argument("--cache", type=Path, default=DEFAULT_CACHE)
    parser.add_argument("--dedup-secs", type=int, default=DEFAULT_DEDUP_SECS)
    parser.add_argument("--record", action="store_true", help="Enregistrer cet incident dans le cache anti-doublon")
    parser.add_argument("--bridget-bin", default=None)
    parser.add_argument("--json", action="store_true", help="Afficher le resultat complet en JSON")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    build_id = args.build_id or detect_local_build_id(args.bridget_bin)
    result = evaluate_incident(
        project=args.project,
        code=args.code,
        action=args.action,
        summary=args.summary,
        build_id=build_id,
        blocking=args.blocking,
        task_id=args.task_id,
        graph_id=args.graph_id,
        request_id=args.request_id,
        recipient_state=args.recipient_state,
        in_flight_secs=args.in_flight_secs,
        caller_kind=args.caller_kind,
        cache_path=args.cache,
        dedup_secs=args.dedup_secs,
        record=args.record,
    )
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"[incident-preflight] verdict={result['verdict']} dedup_key={result['dedup_key']}")
        if result["verdict"] == "send":
            print(f"intent_recommande={result['recommended_intent']} reply=false")
            print("--- MESSAGE ---")
            print(result["report_body"])
        else:
            print(f"motif={result['reason']} : {result['explanation']}")
            print(f"action={result['next_action']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
