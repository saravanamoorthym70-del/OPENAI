#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:-$HOME/Documents/OpenUltron-Complete-Source}"
echo "[preflight] Target: $TARGET"
test -d "$TARGET" || { echo "[preflight] ERROR: Target directory missing: $TARGET" >&2; exit 1; }
for req in server.ts server/safety.ts local_agent/ultron_linux_agent.py; do
  test -f "$TARGET/$req" || { echo "[preflight] ERROR: Missing expected file: $req" >&2; exit 1; }
done
command -v node >/dev/null || { echo "[preflight] ERROR: node not found" >&2; exit 1; }
command -v python3 >/dev/null || { echo "[preflight] ERROR: python3 not found" >&2; exit 1; }
echo "[preflight] Checking migration SHA256SUMS..."
(cd "$(dirname "$0")" && sha256sum -c SHA256SUMS >/dev/null)
echo "[preflight] OK"
