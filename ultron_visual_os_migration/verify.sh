#!/usr/bin/env bash
set -euo pipefail

# Post-install verification script for OpenUltron Visual OS Agent.

TARGET_DIR="${1:-$PWD}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ ! -d "$TARGET_DIR" ]]; then
  echo "FAIL: Target directory does not exist: $TARGET_DIR" >&2
  exit 1
fi
TARGET_DIR="$(cd "$TARGET_DIR" && pwd)"

echo "=== Verifying installed Visual OS Agent files in $TARGET_DIR ==="

PAIRS=(
  "files/local_agent/ultron_linux_agent.py:local_agent/ultron_linux_agent.py"
  "files/server/intentRouter.ts:server/intentRouter.ts"
  "files/server/safety.ts:server/safety.ts"
  "files/server/skydiveRouter.ts:server/skydiveRouter.ts"
  "tests/local_agent/test_agent.py:local_agent/test_agent.py"
  "tests/server/skydiveRouter.test.ts:server/skydiveRouter.test.ts"
)

for pair in "${PAIRS[@]}"; do
  src_rel="${pair%%:*}"
  dst_rel="${pair##*:}"
  src="$SCRIPT_DIR/$src_rel"
  dst="$TARGET_DIR/$dst_rel"
  if [[ ! -f "$dst" ]]; then
    echo "FAIL: Missing installed file: $dst_rel" >&2
    exit 1
  fi
  src_sum="$(sha256sum "$src" | awk '{print $1}')"
  dst_sum="$(sha256sum "$dst" | awk '{print $1}')"
  if [[ "$src_sum" != "$dst_sum" ]]; then
    echo "FAIL: Checksum mismatch for $dst_rel" >&2
    exit 1
  fi
  echo "OK checksum: $dst_rel"
done

echo
echo "=== Python syntax & unit tests ==="
python3 -m py_compile "$TARGET_DIR/local_agent/ultron_linux_agent.py"
echo "OK: py_compile passed"
if [[ -f "$TARGET_DIR/local_agent/test_agent.py" ]]; then
  (cd "$TARGET_DIR" && PYTHONPATH=local_agent python3 -m unittest local_agent/test_agent.py)
fi

if command -v npx >/dev/null 2>&1 && [[ -f "$TARGET_DIR/server/skydiveRouter.test.ts" && -d "$TARGET_DIR/node_modules" ]]; then
  echo
  echo "=== TypeScript tests ==="
  (cd "$TARGET_DIR" && npx tsx --test server/skydiveRouter.test.ts)
else
  echo "INFO: Skipping TS test run (node_modules or npx not present in target dir)."
fi

echo
echo "=== Verification Complete ==="
