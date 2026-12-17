#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
OLLAMA_BIN="$(command -v ollama || true)"
if [[ -z "$OLLAMA_BIN" ]]; then
  echo "Ollama is not installed. Install it from https://ollama.com/download first." >&2
  exit 1
fi

UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_PATH="$UNIT_DIR/openultron-ollama.service"
mkdir -p "$UNIT_DIR"
sed "s|^ExecStart=.*|ExecStart=$OLLAMA_BIN serve|" "$REPO_DIR/systemd/openultron-ollama.service" > "$UNIT_PATH"
chmod 600 "$UNIT_PATH"
systemctl --user daemon-reload
systemctl --user enable --now openultron-ollama.service
echo "Ollama is configured on loopback at http://127.0.0.1:11434"
