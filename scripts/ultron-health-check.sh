#!/usr/bin/env bash
set -u

check_http() {
  local label="$1" url="$2"
  local code
  code="$(curl --silent --show-error --max-time 2 -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || true)"
  if [[ "$code" == 2* ]]; then
    printf 'PASS %-12s HTTP %s\n' "$label" "$code"
  else
    printf 'FAIL %-12s HTTP %s (%s)\n' "$label" "${code:-000}" "$url"
    return 1
  fi
}

failed=0
check_http API http://127.0.0.1:8000/health || failed=1
check_http HUD http://127.0.0.1:5173/ultron || failed=1
check_http OmniRoute http://127.0.0.1:20128/api/health || failed=1

if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet openultron-ydotoold.service; then
  printf 'PASS %-12s service active\n' ydotoold
else
  printf 'BLOCKED %-9s Wayland desktop input unavailable\n' ydotoold
fi

if [[ "${XDG_SESSION_TYPE:-}" == wayland ]]; then
  echo "INFO         guidance overlay is intentionally disabled (cursor safety)."
fi
exit "$failed"
