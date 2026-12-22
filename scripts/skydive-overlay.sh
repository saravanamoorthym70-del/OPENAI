#!/usr/bin/env bash
# Zero-install Skydive Mode floating launcher for Ubuntu GNOME Wayland.
# Launches or toggles a dedicated compact floating Chrome/Chromium `--app` window
# at 420x220 pointed at http://127.0.0.1:3000?mode=skydive, and prints the exact
# GNOME custom shortcut binding command for Ctrl+Shift+U + Always on Top hint.
set -euo pipefail

ULTRON_URL="${ULTRON_SKYDIVE_URL:-http://127.0.0.1:3000?mode=skydive}"
PROFILE_DIR="${ULTRON_SKYDIVE_PROFILE:-/tmp/ultron-skydive}"
PID_FILE="/tmp/ultron-skydive.pid"
SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"

# Toggle behavior: if the floating Skydive Chrome app instance is already running, close it cleanly.
if [[ -f "${PID_FILE}" ]]; then
  OLD_PID="$(cat "${PID_FILE}" 2>/dev/null || true)"
  if [[ -n "${OLD_PID}" ]] && kill -0 "${OLD_PID}" 2>/dev/null; then
    echo "[skydive] Closing existing Skydive overlay (PID ${OLD_PID})..."
    kill -TERM "${OLD_PID}" 2>/dev/null || true
    rm -f "${PID_FILE}"
    exit 0
  fi
  rm -f "${PID_FILE}"
fi

CHROME_BIN=""
for candidate in google-chrome chromium chromium-browser microsoft-edge brave-browser; do
  if command -v "${candidate}" >/dev/null 2>&1; then
    CHROME_BIN="${candidate}"
    break
  fi
done

if [[ -z "${CHROME_BIN}" ]]; then
  echo "ERROR: No Chrome/Chromium binary found (checked google-chrome, chromium, chromium-browser)." >&2
  exit 1
fi

mkdir -p "${PROFILE_DIR}"
chmod 700 "${PROFILE_DIR}"

# Prefer native Wayland Ozone when running on Ubuntu Wayland
OZONE_FLAG=""
if [[ "${XDG_SESSION_TYPE:-}" == "wayland" ]] || [[ -n "${WAYLAND_DISPLAY:-}" ]]; then
  OZONE_FLAG="--ozone-platform-hint=auto"
fi

echo "[skydive] Launching floating Skydive bar via ${CHROME_BIN} -> ${ULTRON_URL}"
"${CHROME_BIN}" \
  ${OZONE_FLAG} \
  --app="${ULTRON_URL}" \
  --window-size=420,220 \
  --user-data-dir="${PROFILE_DIR}" \
  --class="UltronSkydive" \
  --no-first-run \
  --no-default-browser-check \
  >/dev/null 2>&1 &

CHROME_PID=$!
echo "${CHROME_PID}" > "${PID_FILE}"

# Best-effort GNOME Wayland Always-On-Top raise via gdbus if GNOME Shell Eval is permitted
if [[ "${XDG_SESSION_TYPE:-}" == "wayland" ]] && command -v gdbus >/dev/null 2>&1; then
  (
    sleep 1.2
    gdbus call --session \
      --dest org.gnome.Shell \
      --object-path /org/gnome/Shell \
      --method org.gnome.Shell.Eval \
      "(() => { const w = global.get_window_actors().map(a => a.meta_window).find(m => (m.get_wm_class() || '').toLowerCase().includes('skydive') || (m.get_title() || '').includes('Ultron')); if (w) { w.make_above(); w.stick(); return true; } return false; })()" \
      >/dev/null 2>&1 || true
  ) &
fi

cat <<EOF

[skydive] Floating overlay started (PID ${CHROME_PID}).
[skydive] Tip on GNOME Wayland: press Alt+Space on the floating window and click "Always on Top" (if GNOME Unsafe Mode is off).

--- GNOME Wayland Custom Shortcut Setup (Ctrl+Shift+U) ---
1. Open Settings -> Keyboard -> Keyboard Shortcuts -> Custom Shortcuts -> "+"
   Name:    Ultron Skydive Mode
   Command: ${SCRIPT_PATH}
   Shortcut: Ctrl + Shift + U

Or bind directly from terminal via gsettings:
  gsettings set org.gnome.settings-daemon.plugins.media-keys custom-keybindings "['/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/ultron-skydive/']"
  gsettings set org.gnome.settings-daemon.plugins.media-keys.custom-keybinding:/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/ultron-skydive/ name 'Ultron Skydive Mode'
  gsettings set org.gnome.settings-daemon.plugins.media-keys.custom-keybinding:/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/ultron-skydive/ command '${SCRIPT_PATH}'
  gsettings set org.gnome.settings-daemon.plugins.media-keys.custom-keybinding:/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/ultron-skydive/ binding '<Control><Shift>u'

EOF
