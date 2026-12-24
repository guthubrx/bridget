#!/usr/bin/env bash
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"
# Gitleaks ne cherche pas les données personnelles. Les exemples emploient example.com.
if git grep -nIiE '[a-z0-9._%+-]+@(gmail|googlemail|runbox|outlook|hotmail|icloud|yahoo|cartae|sncf|reseau\.sncf)\.(com|fr|app)\b' -- .; then
  printf '%s\n' 'Adresse mail réelle dans les fichiers suivis : la remplacer par une adresse example.com.' >&2
  exit 1
fi
# Une signature de commit est publique, comme un fichier.
if git log HEAD --format='%ae%n%ce' | sort -u | grep -viE '@users\.noreply\.github\.com$|^noreply@github\.com$'; then
  printf '%s\n' 'Adresse mail réelle dans une signature : utiliser son adresse masquée GitHub (git config user.email).' >&2
  exit 1
fi
# Décision de François du 24 décembre 2026 : l'analyse de l'historique sature un poste de travail.
if [[ "$(uname -s)" == Darwin ]]; then
  printf '%s\n' "Adresses vérifiées. L'analyse Gitleaks ne se lance pas sur un Mac : utiliser une machine Linux ou la CI." >&2
  exit 2
fi
if ! command -v gitleaks >/dev/null 2>&1; then
  printf '%s\n' 'Install Gitleaks 8.30.1, then rerun this command.' >&2
  exit 2
fi
if [[ "$(git rev-parse --is-shallow-repository)" == true ]]; then
  printf '%s\n' 'Refusing an incomplete history scan: fetch the full history first.' >&2
  exit 2
fi
# Exact historical fingerprints only. New commits still produce new findings.
gitleaks git "$repo_root" --log-opts=--all --redact=100 --no-banner --no-color \
  --ignore-gitleaks-allow --max-archive-depth=2 \
  --gitleaks-ignore-path "$repo_root/.gitleaksignore"
