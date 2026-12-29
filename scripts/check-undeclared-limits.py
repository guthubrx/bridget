#!/usr/bin/env python3
"""Contrôle permanent des règles et plafonds déclarés (Spec 363 - T026).

Vérifie :
1. Parité exacte entre les règles Rust (crates/bridget-daemon/src/instance_settings/limits.rs),
   la liste d'autorisation serveur Bureau (apps/bridget-desktop/main/limit-change.mjs) et
   les huit rubriques de l'interface (apps/bridget-desktop/renderer/limit-values.mjs).
2. Absence de régression des plafonds produit de référence dans le protocole et le moteur
   (profondeur >= 32, étapes >= 256, lots >= 1000, élément >= 64 Kio, budget >= 4096,
   membres collectif >= 256, conservation des pièces >= 30 jours).
3. Présence du contrat de référence specs/363-agents-et-limites/contracts/regles.md
   couvrant les huit rubriques attendues.
"""

from __future__ import annotations

import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]

EXPECTED_RUBRICS = [
    "Conversations et exécution",
    "Modèles et consommation",
    "Messages et files",
    "Images, fichiers et contexte",
    "Agents et délégations",
    "Réveils et automatisations",
    "Stockage et conservation",
    "Réseau et connexions",
]


def serde_snake_case(name: str) -> str:
    """Reproduit exactement #[serde(rename_all = "snake_case")] de serde_derive."""
    out = []
    for i, ch in enumerate(name):
        if i > 0 and ch.isupper():
            out.append("_")
        out.append(ch.lower())
    return "".join(out)


def extract_rust_rules(text: str) -> set[str]:
    match = re.search(r"pub\(crate\)\s+enum\s+Rule\s*\{([^}]+)\}", text, re.S)
    if not match:
        raise ValueError("enum Rule introuvable dans limits.rs")
    body = re.sub(r"//.*", "", match.group(1))
    rules: set[str] = set()
    pending_rename: str | None = None
    for raw_line in body.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        rename_m = re.search(r'#\[serde\(rename\s*=\s*"([^"]+)"\)\]', line)
        if rename_m:
            pending_rename = rename_m.group(1)
            continue
        if line.startswith("#["):
            continue
        variant = line.rstrip(",").strip()
        if not variant:
            continue
        rules.add(pending_rename if pending_rename is not None else serde_snake_case(variant))
        pending_rename = None
    return rules


def extract_js_array_ids(text: str) -> set[str]:
    match = re.search(r"LIMIT_RULE_IDS\s*=\s*Object\.freeze\(\[([^\]]+)\]\)", text, re.S)
    if not match:
        raise ValueError("LIMIT_RULE_IDS introuvable dans limit-change.mjs")
    return set(re.findall(r"'([a-z0-9_]+)'", match.group(1)))


def extract_ui_rubrics_and_rules(text: str) -> tuple[list[str], set[str]]:
    titles = re.findall(r"title:'([^']+)'", text)
    rule_ids = set(re.findall(r"\{id:'([a-z0-9_]+)',label:'", text))
    return titles, rule_ids


def parse_int_const(path: pathlib.Path, pattern: str) -> int:
    text = path.read_text(encoding="utf-8")
    match = re.search(pattern, text)
    if not match:
        raise ValueError(f"Constante introuvable ({pattern}) dans {path.relative_to(ROOT)}")
    return int(match.group(1).replace("_", ""))


def main() -> int:
    errors: list[str] = []

    limits_rs = ROOT / "crates/bridget-daemon/src/instance_settings/limits.rs"
    limit_change_mjs = ROOT / "apps/bridget-desktop/main/limit-change.mjs"
    limit_values_mjs = ROOT / "apps/bridget-desktop/renderer/limit-values.mjs"
    contract_md = ROOT / "specs/363-agents-et-limites/contracts/regles.md"

    rust_rules = extract_rust_rules(limits_rs.read_text(encoding="utf-8"))
    js_rules = extract_js_array_ids(limit_change_mjs.read_text(encoding="utf-8"))
    ui_titles, ui_rules = extract_ui_rubrics_and_rules(limit_values_mjs.read_text(encoding="utf-8"))

    if rust_rules != js_rules:
        errors.append(
            f"Écart Rust vs limit-change.mjs : seulement Rust={sorted(rust_rules - js_rules)}, "
            f"seulement JS={sorted(js_rules - rust_rules)}"
        )
    if rust_rules != ui_rules:
        errors.append(
            f"Écart Rust vs limit-values.mjs : seulement Rust={sorted(rust_rules - ui_rules)}, "
            f"seulement UI={sorted(ui_rules - rust_rules)}"
        )
    if ui_titles != EXPECTED_RUBRICS:
        errors.append(f"Rubriques UI inattendues : {ui_titles} != {EXPECTED_RUBRICS}")

    contract_text = contract_md.read_text(encoding="utf-8")
    for rubric in EXPECTED_RUBRICS:
        if f"| {rubric} |" not in contract_text:
            errors.append(f"Rubrique absente du contrat regles.md : {rubric}")

    checks = [
        (
            ROOT / "crates/bridget-transport/src/protocol.rs",
            r"pub const MAX_GRAPH_MAP_ITEMS:\s*usize\s*=\s*([0-9_]+);",
            1000,
            "MAX_GRAPH_MAP_ITEMS",
        ),
        (
            ROOT / "crates/bridget-transport/src/protocol.rs",
            r"pub const MAX_GRAPH_MAP_CONCURRENCY:\s*u8\s*=\s*([0-9_]+);",
            16,
            "MAX_GRAPH_MAP_CONCURRENCY",
        ),
        (
            ROOT / "crates/bridget-transport/src/protocol.rs",
            r"pub const MAX_GRAPH_MAP_ITEM_BYTES:\s*usize\s*=\s*([0-9_]+);",
            65536,
            "MAX_GRAPH_MAP_ITEM_BYTES",
        ),
        (
            ROOT / "crates/bridget-transport/src/protocol.rs",
            r"pub const MAX_GRAPH_BUDGET_ROUNDS:\s*u32\s*=\s*([0-9_]+);",
            4096,
            "MAX_GRAPH_BUDGET_ROUNDS",
        ),
        (
            ROOT / "crates/bridget-daemon/src/daemon/native_graphs.rs",
            r"pub\(super\)\s+const\s+MAX_GRAPH_STEPS:\s*usize\s*=\s*([0-9_]+);",
            256,
            "MAX_GRAPH_STEPS",
        ),
        (
            ROOT / "crates/bridget-daemon/src/threads.rs",
            r"pub\(crate\)\s+const\s+MAX_MEMBERS:\s*usize\s*=\s*([0-9_]+);",
            256,
            "MAX_MEMBERS",
        ),
        (
            ROOT / "crates/bridget-daemon/src/delegation_lineage.rs",
            r"self\.parent_lineage_with_limit\(parent,\s*([0-9_]+)\)",
            32,
            "delegation_lineage depth",
        ),
        (
            ROOT / "apps/bridget-desktop/main/piece-delivery.mjs",
            r"export const DEFAULT_PIECE_RETENTION_DAYS\s*=\s*([0-9_]+)",
            30,
            "DEFAULT_PIECE_RETENTION_DAYS",
        ),
    ]
    for path, pat, minimum, label in checks:
        try:
            val = parse_int_const(path, pat)
            if val < minimum:
                errors.append(f"Régression sur {label} : {val} < {minimum}")
        except ValueError as exc:
            errors.append(str(exc))

    if errors:
        for err in errors:
            print(f"[check-undeclared-limits] ERREUR : {err}", file=sys.stderr)
        return 1

    print(
        f"[check-undeclared-limits] OK : {len(rust_rules)} règles synchronisées sur "
        f"{len(ui_titles)} rubriques et {len(checks)} plafonds produit vérifiés."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
