#!/usr/bin/env bash
set -euo pipefail

# Install a small root-owned ydotool daemon, exposing only a mode-0600 socket
# to this account. This avoids adding the account to the broad "input" group.
UID_NUM="$(id -u)"
GID_NUM="$(id -g)"
SOCKET="/run/openultron-ydotoold/${UID_NUM}.sock"
DAEMON="$(command -v ydotoold || true)"
if [[ -z "$DAEMON" ]]; then
  echo "ydotoold is missing. Install ydotool first (for Ubuntu: sudo apt install ydotool)." >&2
  exit 1
fi
if [[ ! "$UID_NUM:$GID_NUM" =~ ^[0-9]+:[0-9]+$ ]]; then
  echo "Could not determine a numeric user and group ID." >&2
  exit 1
fi

UNIT="$(mktemp)"
trap 'rm -f "$UNIT"' EXIT
cat > "$UNIT" <<EOF
[Unit]
Description=OpenUltron private ydotool daemon
After=systemd-udev-settle.service

[Service]
Type=simple
RuntimeDirectory=openultron-ydotoold
RuntimeDirectoryMode=0711
ExecStart=$DAEMON --socket-path=$SOCKET --socket-own=$UID_NUM:$GID_NUM --socket-perm=0600
Restart=on-failure
RestartSec=2
UMask=0077

[Install]
WantedBy=multi-user.target
EOF

sudo install -o root -g root -m 0644 "$UNIT" /etc/systemd/system/openultron-ydotoold.service
sudo systemctl daemon-reload
sudo systemctl enable --now openultron-ydotoold.service
echo "Installed. Socket: $SOCKET (owner-only access)."
