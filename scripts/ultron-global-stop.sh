#!/usr/bin/env bash
set -euo pipefail
runtime_dir="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
pid_file="$runtime_dir/openultron-api.pid"
if [[ ! -r "$pid_file" ]]; then
  exit 0
fi
pid="$(<"$pid_file")"
[[ "$pid" =~ ^[0-9]+$ ]] || exit 0
[[ -r "/proc/$pid/status" && -r "/proc/$pid/cmdline" ]] || exit 0

# Refuse stale/reused PID files. The runtime directory is private to this
# account, and the target must still be this account's Ultron Python server.
/usr/bin/python3 - "$pid" <<'PY' || exit 0
import pathlib, sys
pid = sys.argv[1]
try:
    status = pathlib.Path(f"/proc/{pid}/status").read_text()
    uid_line = next(line for line in status.splitlines() if line.startswith("Uid:"))
    if int(uid_line.split()[1]) != __import__("os").getuid():
        raise SystemExit(1)
    command = pathlib.Path(f"/proc/{pid}/cmdline").read_bytes().replace(b"\0", b" ").lower()
    if not any(token in command for token in (b"ultron", b"openjarvis", b"uvicorn")):
        raise SystemExit(1)
except (OSError, StopIteration, ValueError):
    raise SystemExit(1)
PY

kill -USR1 "$pid" 2>/dev/null || true
