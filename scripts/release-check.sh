#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "=== [1/5] Unit & Regression Tests ==="
npx tsx --test \
  server/phase1Stability.test.ts \
  server/secretsLoader.test.ts \
  server/nvidia.test.ts \
  server/voiceCommandRouter.test.ts \
  server/phase34.test.ts \
  server/phase56.test.ts \
  server/intentRouter.test.ts \
  server/phase78.test.ts \
  server/phase910.test.ts \
  server/release12.test.ts \
  server/skydiveRouter.test.ts

echo "=== [2/5] Frontend Typecheck ==="
npm run lint

echo "=== [3/5] Production Build ==="
npm run build

echo "=== [4/5] Python Syntax & Agent Tests (py_compile + unittest) ==="
if command -v python3 >/dev/null 2>&1; then
  python3 -m py_compile local_agent/ultron_linux_agent.py local_agent/wake_word.py local_agent/test_agent.py src/ultron/server/skydive_routes.py
  echo "py_compile passed for local_agent/*.py and src/ultron/server/skydive_routes.py"
  PYTHONPATH=local_agent python3 -m unittest local_agent/test_agent.py
else
  echo "WARN: python3 not found; skipping py_compile and python unittest"
fi

echo "=== [5/5] Env & Secret Hygiene Scan ==="
if [ -f ".env" ]; then
  PERMS="$(stat -c '%a' .env 2>/dev/null || stat -f '%Lp' .env 2>/dev/null || echo 'unknown')"
  if [ "$PERMS" != "600" ] && [ "$PERMS" != "400" ]; then
    echo "WARN: .env permissions are $PERMS (recommended: chmod 600 .env)"
  fi
fi

SECRET_HITS="$(grep -rnIE \
  --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=.git --exclude='*.test.ts' --exclude='test_*.py' --exclude='.env*' \
  '(AIza[0-9A-Za-z_-]{25,}|sk-[0-9A-Za-z_-]{24,}|ghp_[0-9A-Za-z]{24,}|-----BEGIN (RSA|EC|OPENSSH) PRIVATE KEY-----)' \
  server.ts server/ frontend/src/ local_agent/ || true)"

if [ -n "$SECRET_HITS" ]; then
  echo "ERROR: Potential hardcoded secret detected:"
  echo "$SECRET_HITS"
  exit 1
fi

echo "=== Release check PASSED ==="
