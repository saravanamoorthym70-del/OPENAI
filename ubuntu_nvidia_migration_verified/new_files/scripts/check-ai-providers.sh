#!/usr/bin/env bash
# ULTRON Local AI Provider Health Check (Zero Credentials Exposed)
# Checks ~/.config/ultron/secrets.env permissions (0600), .gitignore rules,
# Gemini/NVIDIA NIM configuration status, and optional live NVIDIA probe.
#
# Usage:
#   ./scripts/check-ai-providers.sh [--live] [--json] [--secrets-file <path>] [--repo-dir <path>]
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
HEALTH_SCRIPT="$REPO_DIR/server/nvidiaHealthCheck.ts"

if ! command -v node >/dev/null 2>&1; then
  echo "[FAIL] node is required to run the AI provider health check." >&2
  exit 1
fi

if [[ ! -f "$HEALTH_SCRIPT" ]]; then
  echo "[FAIL] Missing $HEALTH_SCRIPT" >&2
  exit 1
fi

has_repo_dir=0
for arg in "$@"; do
  if [[ "$arg" == "--repo-dir" ]]; then
    has_repo_dir=1
    break
  fi
done

if [[ "$has_repo_dir" -eq 1 ]]; then
  exec node --experimental-strip-types "$HEALTH_SCRIPT" "$@"
else
  exec node --experimental-strip-types "$HEALTH_SCRIPT" --repo-dir "$REPO_DIR" "$@"
fi
