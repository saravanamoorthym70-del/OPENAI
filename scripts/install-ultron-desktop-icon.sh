#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
mkdir -p "$APP_DIR"
chmod 700 "$APP_DIR"
export ULTRON_LAUNCHER="$REPO_DIR/scripts/start-ultron-linux.sh"
export ULTRON_DESKTOP_FILE="$APP_DIR/openultron.desktop"
python3 - <<'PY'
import os
from pathlib import Path

launcher = os.environ["ULTRON_LAUNCHER"]
desktop = Path(os.environ["ULTRON_DESKTOP_FILE"])
escaped = launcher.replace("\\", "\\\\").replace('"', '\\"')
desktop.write_text(
    "[Desktop Entry]\n"
    "Version=1.0\n"
    "Type=Application\n"
    "Name=Open Ultron\n"
    "Comment=Start the local Ultron voice assistant\n"
    f'Exec="{escaped}"\n'
    "Terminal=false\n"
    "Categories=Utility;\n",
    encoding="utf-8",
)
desktop.chmod(0o644)
PY
echo "Installed desktop icon: $APP_DIR/openultron.desktop"
