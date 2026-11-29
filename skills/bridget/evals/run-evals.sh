#!/usr/bin/env bash
# Starter eval genere automatiquement par harness-sim pour bridget
set -uo pipefail
INPUT="${1:-}"
if [ -z "$INPUT" ] || [ ! -e "$INPUT" ]; then
  echo '{"error": "input missing"}'
  exit 2
fi
python3 - "$INPUT" <<'PY'
import json, sys
from pathlib import Path

raw = Path(sys.argv[1]).read_text(encoding="utf-8", errors="replace").lower()
checks = ["une seule route", "au plus une fois", "même clé", "bridget-signalement"]
passed = 0
failures = []
for idx, phrase in enumerate(checks, start=1):
    if phrase.lower() in raw:
        passed += 1
    else:
        failures.append(f"check_{idx}: missing '{phrase}'")
total = len(checks)
rate = round(passed / total, 4) if total else 1.0
print(json.dumps({"pass_rate": rate, "passed": passed, "total": total, "failures": failures}, ensure_ascii=False))
sys.exit(0 if rate == 1.0 else 1)
PY
