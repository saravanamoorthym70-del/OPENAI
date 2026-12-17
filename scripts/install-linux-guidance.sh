#!/usr/bin/env bash
set -euo pipefail

# Desktop-wide guidance stays disabled until Wayland pointer pass-through can
# be demonstrated reliably. Preserve the emergency stop shortcut setup here.
REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
STOP_SCRIPT="$REPO_DIR/scripts/ultron-global-stop.sh"
chmod 700 "$STOP_SCRIPT"

STOP_SCRIPT="$STOP_SCRIPT" /usr/bin/python3 - <<'PY'
import os
import shlex
import gi

gi.require_version("Gio", "2.0")
from gi.repository import Gio

base = "org.gnome.settings-daemon.plugins.media-keys"
path = "/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/ultron-emergency-stop/"
settings = Gio.Settings.new(base)
paths = list(settings.get_strv("custom-keybindings"))
if path not in paths:
    paths.append(path)
    settings.set_strv("custom-keybindings", paths)
custom = Gio.Settings.new_with_path(base + ".custom-keybinding", path)
custom.set_string("name", "Ultron Emergency Stop")
custom.set_string("command", shlex.quote(os.environ["STOP_SCRIPT"]))
custom.set_string("binding", "<Control><Alt><Shift>Escape")
print("Installed Ctrl+Alt+Shift+Escape to stop Ultron.")
PY

echo "Desktop-wide guidance remains disabled for cursor safety; guidance appears inside the Ultron window."
