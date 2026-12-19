#!/usr/bin/env python3
"""Audit 0-jeton de disponibilite flotte, classement et bilan terrain d'un modele Bridget.

Usage :
  python3 scripts/model-intake-audit.py gemini-helium
  python3 scripts/model-intake-audit.py gemini-helium --check-cli --window 7
  python3 scripts/model-intake-audit.py --all-unclassified --json
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import statistics
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

EFFORT_SUFFIX_RE = re.compile(r"-(minimal|low|medium|high|xhigh|max|ultra)$")
ORCHESTRATOR_ALIASES = {"auto", "default", "gemini-pro-orchestrator"}
SUCCESS_STATES = {"completed", "result_available"}
DEFAULT_MASTER_HOST = "cartae"


def is_internal_orchestrator_alias(base_model: str) -> bool:
    b = (base_model or "").strip().lower()
    return b in ORCHESTRATOR_ALIASES or b.startswith("gemini-pro-orchestrator-")
DEFAULT_MASTER_AGENTS = "/home/moi/.cache/bridget-core/agents.json"
DEFAULT_MASTER_SETTINGS = "/home/moi/.config/bridget/settings.json"
DEFAULT_MASTER_DB = "/home/moi/.cache/bridget-core/bridget.db"

CLI_CHECKS = {
    "antigravity": ("agy", "--version"),
    "claude": ("claude", "--version"),
    "codex": ("codex", "--version"),
    "cursor": ("cursor-agent", "--version"),
}


def canonical_base_model(model: str) -> str:
    raw = (model or "").strip().lower()
    if "[" in raw:
        raw = raw.split("[", 1)[0]
    return EFFORT_SUFFIX_RE.sub("", raw)


def run_ssh_json(host: str, script: str, script_args: list[str], timeout: int = 20) -> Any:
    proc = subprocess.run(
        ["ssh", "-o", "ConnectTimeout=6", host, "python3", "-", *script_args],
        input=script,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"ssh {host} a echoue (rc={proc.returncode}): {proc.stderr.strip()}")
    return json.loads(proc.stdout)


REMOTE_MASTER_SCRIPT = """
import json, re, sqlite3, statistics, sys, time
from pathlib import Path

agents_path, settings_path, db_path_str, window_str = sys.argv[1:5]
EFFORT_RE = re.compile(r"-(minimal|low|medium|high|xhigh|max|ultra)$")

def canon(m):
    raw = (m or "").strip().lower()
    if "[" in raw:
        raw = raw.split("[", 1)[0]
    return EFFORT_RE.sub("", raw)

agents = json.loads(Path(agents_path).read_text(encoding="utf-8"))
settings = json.loads(Path(settings_path).read_text(encoding="utf-8"))
since = int(time.time()) - int(window_str) * 86400
stats = {}
db_path = Path(db_path_str)
if db_path.exists():
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=2.0)
    try:
        for (raw,) in con.execute("SELECT payload FROM native_delegations"):
            try:
                d = json.loads(raw)
            except (json.JSONDecodeError, TypeError):
                continue
            ts = d.get("completed_at") or d.get("updated_at") or d.get("started_at") or 0
            if not isinstance(ts, (int, float)) or ts < since:
                continue
            model = canon(d.get("request", {}).get("model") or "")
            if not model:
                continue
            state = str(d.get("state") or "")
            if state in ("completed", "result_available"):
                bucket = "completed"
            elif state in ("failed", "cancelled"):
                bucket = state
            else:
                continue
            rec = stats.setdefault(model, {"completed": 0, "failed": 0, "cancelled": 0, "durations": []})
            rec[bucket] += 1
            st_at = d.get("started_at")
            end_at = d.get("completed_at")
            if isinstance(st_at, (int, float)) and isinstance(end_at, (int, float)) and end_at > st_at:
                rec["durations"].append(int(end_at - st_at))
    finally:
        con.close()

summary = {}
for m, rec in stats.items():
    total = rec["completed"] + rec["failed"] + rec["cancelled"]
    durs = rec["durations"]
    summary[m] = {
        "total": total,
        "completed": rec["completed"],
        "failed": rec["failed"],
        "cancelled": rec["cancelled"],
        "success_rate_pct": round(100.0 * rec["completed"] / total, 1) if total else None,
        "median_duration_secs": int(statistics.median(durs)) if durs else None,
    }
print(json.dumps({"agents": agents, "settings": settings, "stats": summary}))
"""


def load_master_state(
    master_host: str,
    local_agents: str | None,
    local_settings: str | None,
    local_db: str | None,
    window_days: int,
) -> tuple[dict[str, Any], dict[str, Any], dict[str, dict[str, Any]]]:
    if local_agents and local_settings:
        agents = json.loads(Path(local_agents).read_text(encoding="utf-8"))
        settings = json.loads(Path(local_settings).read_text(encoding="utf-8"))
        stats = collect_db_stats_local(local_db, window_days) if local_db else {}
        return agents, settings, stats

    payload = run_ssh_json(
        master_host,
        REMOTE_MASTER_SCRIPT,
        [DEFAULT_MASTER_AGENTS, DEFAULT_MASTER_SETTINGS, DEFAULT_MASTER_DB, str(int(window_days))],
        timeout=30,
    )
    return payload["agents"], payload["settings"], payload["stats"]


def collect_db_stats_local(db_path: str, window_days: int) -> dict[str, dict[str, Any]]:
    path = Path(db_path)
    if not path.exists():
        return {}
    since = int(time.time()) - int(window_days) * 86400
    stats: dict[str, dict[str, Any]] = {}
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=2.0)
    try:
        for (raw,) in con.execute("SELECT payload FROM native_delegations"):
            try:
                d = json.loads(raw)
            except (json.JSONDecodeError, TypeError):
                continue
            ts = d.get("completed_at") or d.get("updated_at") or d.get("started_at") or 0
            if not isinstance(ts, (int, float)) or ts < since:
                continue
            model = canonical_base_model(d.get("request", {}).get("model") or "")
            if not model:
                continue
            state = str(d.get("state") or "")
            if state in SUCCESS_STATES:
                bucket = "completed"
            elif state in ("failed", "cancelled"):
                bucket = state
            else:
                continue
            rec = stats.setdefault(model, {"completed": 0, "failed": 0, "cancelled": 0, "durations": []})
            rec[bucket] += 1
            st_at = d.get("started_at")
            end_at = d.get("completed_at")
            if isinstance(st_at, (int, float)) and isinstance(end_at, (int, float)) and end_at > st_at:
                rec["durations"].append(int(end_at - st_at))
    finally:
        con.close()

    out: dict[str, dict[str, Any]] = {}
    for m, rec in stats.items():
        total = rec["completed"] + rec["failed"] + rec["cancelled"]
        durs = rec["durations"]
        out[m] = {
            "total": total,
            "completed": rec["completed"],
            "failed": rec["failed"],
            "cancelled": rec["cancelled"],
            "success_rate_pct": round(100.0 * rec["completed"] / total, 1) if total else None,
            "median_duration_secs": int(statistics.median(durs)) if durs else None,
        }
    return out


def classify_model(settings: dict[str, Any], base_model: str) -> dict[str, Any]:
    base = canonical_base_model(base_model)
    archived = {canonical_base_model(m) for m in settings.get("archived_models", [])}
    if base in archived:
        return {
            "status": "archived",
            "class": None,
            "rank": None,
            "release_date": settings.get("model_release_dates", {}).get(base),
        }
    classes = settings.get("classes", {})
    for cls in ("S", "A", "B", "C"):
        items = [canonical_base_model(m) for m in classes.get(cls, [])]
        if base in items:
            return {
                "status": "classified",
                "class": cls,
                "rank": items.index(base),
                "release_date": settings.get("model_release_dates", {}).get(base),
            }
    return {
        "status": "unclassified",
        "class": "A (defaut provisoire)",
        "rank": None,
        "release_date": settings.get("model_release_dates", {}).get(base),
    }


def discover_unclassified_models(agents: dict[str, Any], settings: dict[str, Any]) -> list[dict[str, Any]]:
    rp = agents.get("routing_policy", {})
    conns = {c["connection_id"]: c for c in rp.get("connections", []) if c.get("enabled")}
    mc = rp.get("model_catalog", {})
    found: dict[str, dict[str, Any]] = {}
    for cid, conn in conns.items():
        engine = conn.get("engine", "")
        machine = conn.get("machine_id", "")
        for entry in mc.get(cid, []):
            raw_model = str(entry.get("model") or "")
            base = canonical_base_model(raw_model)
            if not base or is_internal_orchestrator_alias(base):
                continue
            info = classify_model(settings, base)
            if info["status"] == "unclassified":
                rec = found.setdefault(base, {"model": base, "engines": set(), "machines": set(), "connections": set()})
                rec["engines"].add(engine)
                rec["machines"].add(machine)
                rec["connections"].add(cid)
    return [
        {
            "model": rec["model"],
            "engines": sorted(rec["engines"]),
            "machines": sorted(rec["machines"]),
            "connection_count": len(rec["connections"]),
        }
        for rec in sorted(found.values(), key=lambda r: r["model"])
    ]


def audit_model_coverage(agents: dict[str, Any], target_model: str, engine_filter: str | None = None) -> dict[str, Any]:
    target = canonical_base_model(target_model)
    rp = agents.get("routing_policy", {})
    enabled_conns = [c for c in rp.get("connections", []) if c.get("enabled")]
    mc = rp.get("model_catalog", {})

    matched_engines: set[str] = set()
    present: list[dict[str, Any]] = []
    for conn in enabled_conns:
        cid = conn["connection_id"]
        engine = conn.get("engine", "")
        if engine_filter and engine != engine_filter:
            continue
        variants = sorted(
            str(e.get("model"))
            for e in mc.get(cid, [])
            if canonical_base_model(str(e.get("model") or "")) == target
        )
        if variants:
            matched_engines.add(engine)
            present.append(
                {
                    "connection_id": cid,
                    "machine_id": conn.get("machine_id", ""),
                    "engine": engine,
                    "variants": variants,
                }
            )

    relevant_engines = {engine_filter} if engine_filter else matched_engines
    missing: list[dict[str, Any]] = []
    if relevant_engines:
        present_ids = {p["connection_id"] for p in present}
        for conn in enabled_conns:
            cid = conn["connection_id"]
            engine = conn.get("engine", "")
            if engine in relevant_engines and cid not in present_ids:
                missing.append(
                    {
                        "connection_id": cid,
                        "machine_id": conn.get("machine_id", ""),
                        "engine": engine,
                    }
                )

    return {
        "model": target,
        "engines": sorted(relevant_engines),
        "present_count": len(present),
        "missing_count": len(missing),
        "present": sorted(present, key=lambda x: (x["machine_id"], x["connection_id"])),
        "missing": sorted(missing, key=lambda x: (x["machine_id"], x["connection_id"])),
    }


def probe_fleet_cli_versions(machines: list[str], engines: list[str]) -> dict[str, dict[str, str]]:
    targets = [e for e in engines if e in CLI_CHECKS] or list(CLI_CHECKS.keys())
    results: dict[str, dict[str, str]] = {}
    local_host = os.uname().nodename.split(".")[0].lower()

    for machine in sorted(set(machines)):
        entry: dict[str, str] = {}
        cmd_lines = ['export PATH="$HOME/.local/bin:/opt/homebrew/bin:$PATH"']
        for eng in targets:
            binary, flag = CLI_CHECKS[eng]
            cmd_lines.append(
                f'if command -v {binary} >/dev/null 2>&1; then '
                f'echo "{eng}=$({binary} {flag} 2>&1 | head -n 1)"; '
                f'else echo "{eng}=ABSENT"; fi'
            )
        shell_cmd = "\n".join(cmd_lines)
        try:
            if machine == "monordinateur" or machine.lower() == local_host:
                proc = subprocess.run(
                    ["/bin/sh", "-c", shell_cmd],
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                )
            else:
                proc = subprocess.run(
                    ["ssh", "-o", "ConnectTimeout=5", machine, shell_cmd],
                    capture_output=True,
                    text=True,
                    timeout=12,
                    check=False,
                )
            if proc.returncode != 0 and not proc.stdout.strip():
                entry["_error"] = f"injoignable (rc={proc.returncode})"
            else:
                for line in proc.stdout.splitlines():
                    if "=" in line:
                        k, v = line.split("=", 1)
                        entry[k.strip()] = v.strip()
        except subprocess.TimeoutExpired:
            entry["_error"] = "timeout"
        results[machine] = entry
    return results


def build_report(
    agents: dict[str, Any],
    settings: dict[str, Any],
    stats: dict[str, dict[str, Any]],
    model: str | None,
    engine_filter: str | None,
    window_days: int,
    check_cli: bool,
) -> dict[str, Any]:
    unclassified = discover_unclassified_models(agents, settings)
    classes = settings.get("classes", {})
    witness_stats: dict[str, list[dict[str, Any]]] = {}
    for cls in ("S", "A", "B", "C"):
        rows = []
        for m in classes.get(cls, []):
            base = canonical_base_model(m)
            rows.append({"model": base, "stats": stats.get(base)})
        witness_stats[cls] = rows

    report: dict[str, Any] = {
        "window_days": window_days,
        "unclassified_models": unclassified,
        "classes": classes,
        "witness_stats": witness_stats,
    }

    if model:
        base = canonical_base_model(model)
        coverage = audit_model_coverage(agents, base, engine_filter=engine_filter)
        classification = classify_model(settings, base)
        report["target"] = {
            "model": base,
            "classification": classification,
            "coverage": coverage,
            "runtime_stats": stats.get(base),
        }
        if check_cli:
            machines = [
                m_id
                for m_id, cfg in agents.get("machines", {}).items()
                if cfg.get("enabled", True)
            ]
            if not machines:
                machines = sorted(
                    {
                        c.get("machine_id", "")
                        for c in agents.get("routing_policy", {}).get("connections", [])
                        if c.get("enabled") and c.get("machine_id")
                    }
                )
            report["cli_versions"] = probe_fleet_cli_versions(machines, coverage["engines"])
    elif check_cli:
        machines = sorted(
            {
                c.get("machine_id", "")
                for c in agents.get("routing_policy", {}).get("connections", [])
                if c.get("enabled") and c.get("machine_id")
            }
        )
        report["cli_versions"] = probe_fleet_cli_versions(machines, list(CLI_CHECKS.keys()))

    return report


def format_text(report: dict[str, Any]) -> str:
    lines: list[str] = []
    target = report.get("target")
    if target:
        cov = target["coverage"]
        cls = target["classification"]
        st = target["runtime_stats"]
        lines.append(f"=== AUDIT MODELE : {target['model']} ===")
        lines.append(
            f"Classement actuel : {cls['status']} | classe={cls['class']} | rang={cls['rank']} | date={cls['release_date']}"
        )
        lines.append(
            f"Couverture flotte : {cov['present_count']} presente(s), {cov['missing_count']} manquante(s) | moteurs={cov['engines']}"
        )
        for p in cov["present"]:
            lines.append(
                f"  OK  {p['machine_id']:14} {p['connection_id']:42} ({len(p['variants'])} variante(s))"
            )
        for m in cov["missing"]:
            lines.append(f"  MANQUE {m['machine_id']:11} {m['connection_id']:42} ({m['engine']})")
        if st:
            lines.append(
                f"Terrain ({report['window_days']} j) : {st['completed']}/{st['total']} reussies "
                f"({st['success_rate_pct']} %), {st['failed']} echecs, duree mediane={st['median_duration_secs']} s"
            )
        else:
            lines.append(f"Terrain ({report['window_days']} j) : aucune mission terminee observee")

    if "cli_versions" in report:
        lines.append("=== VERSIONS CLI FLOTTE ===")
        for machine, vers in sorted(report["cli_versions"].items()):
            summary = ", ".join(f"{k}={v}" for k, v in sorted(vers.items()))
            lines.append(f"  {machine:14} {summary}")

    lines.append("=== TEMOINS ACTUELS PAR CLASSE ===")
    for cls in ("S", "A", "B", "C"):
        parts = []
        for row in report["witness_stats"].get(cls, []):
            st = row["stats"]
            if st and st["total"] > 0:
                parts.append(f"{row['model']} ({st['completed']}/{st['total']} OK, {st['success_rate_pct']}%)")
            else:
                parts.append(row["model"])
        lines.append(f"  {cls} : {', '.join(parts) if parts else '(vide)'}")

    uncl = report.get("unclassified_models", [])
    if uncl:
        lines.append(f"=== MODELES NON CLASSES ({len(uncl)}) ===")
        for item in uncl:
            lines.append(
                f"  {item['model']:28} moteurs={item['engines']} machines={item['machines']} ({item['connection_count']} conn.)"
            )
    else:
        lines.append("=== MODELES NON CLASSES (0) ===")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Audit 0-jeton flotte, classement et bilan terrain d'un modele Bridget."
    )
    parser.add_argument("model", nargs="?", help="Nom du modele a auditer (ex. gemini-helium)")
    parser.add_argument("--all-unclassified", action="store_true", help="Lister tous les modeles non classes")
    parser.add_argument("--engine", help="Filtrer sur un moteur (antigravity, codex, claude, cursor)")
    parser.add_argument("--window", type=int, default=7, help="Fenetre terrain en jours (defaut: 7)")
    parser.add_argument("--check-cli", action="store_true", help="Verifier les versions CLI sur la flotte")
    parser.add_argument("--master-host", default=DEFAULT_MASTER_HOST, help="Hote SSH maitre (defaut: cartae)")
    parser.add_argument("--local-agents", help="Chemin local agents.json (hors SSH / tests)")
    parser.add_argument("--local-settings", help="Chemin local settings.json (hors SSH / tests)")
    parser.add_argument("--local-db", help="Chemin local bridget.db (hors SSH / tests)")
    parser.add_argument("--json", action="store_true", help="Sortie JSON")
    args = parser.parse_args(argv)

    if not args.model and not args.all_unclassified:
        parser.error("Indiquez un nom de modele ou --all-unclassified.")

    agents, settings, stats = load_master_state(
        master_host=args.master_host,
        local_agents=args.local_agents,
        local_settings=args.local_settings,
        local_db=args.local_db,
        window_days=args.window,
    )
    report = build_report(
        agents=agents,
        settings=settings,
        stats=stats,
        model=args.model,
        engine_filter=args.engine,
        window_days=args.window,
        check_cli=args.check_cli,
    )
    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    else:
        print(format_text(report))
    return 0


if __name__ == "__main__":
    sys.exit(main())
