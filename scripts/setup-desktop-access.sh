#!/usr/bin/env bash
# ==============================================================================
# ULTRON — Non-Destructive Ubuntu Wayland Desktop Access Checker (Phase 5)
# ==============================================================================
# Safe, read-only verifier for full GNOME Wayland desktop control prerequisites:
#   - `input` group membership (for evdev hardware kill-switch / mouse override)
#   - ydotool daemon socket rw access (/run/openultron-ydotoold/<uid>.sock)
#   - Wayland portal, PipeWire, screenshot & Python bridges (pyatspi, gi, dbus_next, evdev)
#   - Portal restore token permissions (mode 0600; NEVER prints token or secrets)
#
# Never reads or modifies .env, ~/.config/ultron/secrets.env, or openultron-ydotoold.service.
# Prints exact copy-paste sudo commands only for items that are actually missing.
# ==============================================================================
set -u

CHECK_ONLY=1
STRICT=0

for arg in "$@"; do
  case "$arg" in
    --check)
      CHECK_ONLY=1
      ;;
    --strict)
      STRICT=1
      ;;
    -h|--help)
      cat <<EOF
Usage: $0 [--check] [--strict]

Options:
  --check   Read-only verification (default; exits 0 unless --strict is also set)
  --strict  Exit non-zero if any required Wayland package, socket, or group is missing
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (use --help)" >&2
      exit 2
      ;;
  esac
done

UID_NUM="$(id -u)"
CURRENT_USER="${USER:-$(id -un)}"
PORTAL_TOKEN_FILE="${ULTRON_PORTAL_TOKEN_PATH:-${HOME}/.config/ultron/portal-restore.json}"

OK_COUNT=0
MISSING_COUNT=0
APT_MISSING=()
PIP_MISSING=()
NEEDS_INPUT_GROUP=0
NEEDS_VIDEO_GROUP=0
NEEDS_SOCKET_HINT=0
NEEDS_PORTAL_GRANT=0

report_ok() {
  printf '[PASS]    %-36s %s\n' "$1" "$2"
  OK_COUNT=$((OK_COUNT + 1))
}

report_missing() {
  printf '[MISSING] %-36s %s\n' "$1" "$2"
  MISSING_COUNT=$((MISSING_COUNT + 1))
}

echo "=============================================================================="
echo "ULTRON Phase 5 — Ubuntu Wayland Desktop Access Check (read-only=${CHECK_ONLY})"
echo "Session: XDG_SESSION_TYPE=${XDG_SESSION_TYPE:-unset} WAYLAND_DISPLAY=${WAYLAND_DISPLAY:-unset}"
echo "=============================================================================="

# 1. `input` group check for physical evdev kill-switch / mouse override
USER_GROUPS="$(id -nG 2>/dev/null || true)"
if printf '%s\n' "$USER_GROUPS" | tr ' ' '\n' | grep -qx "input"; then
  report_ok "Group: input" "User '${CURRENT_USER}' belongs to 'input'"
else
  report_missing "Group: input" "User '${CURRENT_USER}' is not in 'input' group (needed for evdev kill-switch)"
  NEEDS_INPUT_GROUP=1
fi

# 1b. `video` group check for non-root backlight brightness control
if printf '%s\n' "$USER_GROUPS" | tr ' ' '\n' | grep -qx "video"; then
  report_ok "Group: video" "User '${CURRENT_USER}' belongs to 'video'"
else
  report_missing "Group: video" "User '${CURRENT_USER}' is not in 'video' group (needed for direct sysfs brightness)"
  NEEDS_VIDEO_GROUP=1
fi

# 2. ydotool socket rw check
FOUND_SOCK=""
for sock in "${YDOTOOL_SOCKET:-}" "${ULTRON_YDOTOOL_SOCKET:-}" "/run/openultron-ydotoold/${UID_NUM}.sock" "/run/openultron-ydotoold/1000.sock" "/run/ydotoold.sock"; do
  if [[ -n "$sock" && -S "$sock" ]]; then
    FOUND_SOCK="$sock"
    break
  fi
done

if [[ -n "$FOUND_SOCK" ]]; then
  if [[ -r "$FOUND_SOCK" && -w "$FOUND_SOCK" ]]; then
    report_ok "ydotoold socket" "rw accessible: ${FOUND_SOCK}"
  else
    report_missing "ydotoold socket" "Socket exists but lacks rw permission for ${CURRENT_USER}: ${FOUND_SOCK}"
    NEEDS_SOCKET_HINT=1
  fi
else
  report_missing "ydotoold socket" "Socket not found (/run/openultron-ydotoold/${UID_NUM}.sock)"
  NEEDS_SOCKET_HINT=1
fi

# 3. System binaries & Wayland portal packages
check_dpkg_or_bin() {
  local label="$1"
  local pkg="$2"
  local bin_check="${3:-}"
  local path_hint="${4:-}"

  if [[ -n "$bin_check" ]] && command -v "$bin_check" >/dev/null 2>&1; then
    report_ok "$label" "$(command -v "$bin_check")"
    return 0
  fi
  if [[ -n "$path_hint" && -x "$path_hint" ]]; then
    report_ok "$label" "$path_hint"
    return 0
  fi
  if command -v dpkg-query >/dev/null 2>&1 && dpkg-query -W -f='${Status}\n' "$pkg" 2>/dev/null | grep -q "install ok installed"; then
    report_ok "$label" "package ${pkg} installed"
    return 0
  fi
  report_missing "$label" "Missing package '${pkg}'"
  APT_MISSING+=("$pkg")
  return 1
}

check_dpkg_or_bin "Package: xdg-desktop-portal" "xdg-desktop-portal" "" "/usr/libexec/xdg-desktop-portal"
check_dpkg_or_bin "Package: xdg-desktop-portal-gnome" "xdg-desktop-portal-gnome" "" "/usr/libexec/xdg-desktop-portal-gnome"
check_dpkg_or_bin "Package: pipewire" "pipewire" "pipewire" ""
check_dpkg_or_bin "Package: ydotool" "ydotool" "ydotool" ""
check_dpkg_or_bin "Package: grim" "grim" "grim" ""
check_dpkg_or_bin "Package: wl-clipboard" "wl-clipboard" "wl-copy" ""
check_dpkg_or_bin "Package: brightnessctl" "brightnessctl" "brightnessctl" ""

# 4. Python bridges (pyatspi, gi, dbus_next, evdev)
if command -v python3 >/dev/null 2>&1; then
  check_py_dep() {
    local mod="$1"
    local label="$2"
    local apt_pkg="$3"
    local pip_pkg="$4"
    if python3 -c "import ${mod}" >/dev/null 2>&1; then
      report_ok "Python: ${label}" "importable"
    else
      report_missing "Python: ${label}" "Module '${mod}' not importable"
      if [[ -n "$apt_pkg" ]]; then
        APT_MISSING+=("$apt_pkg")
      fi
      if [[ -n "$pip_pkg" ]]; then
        PIP_MISSING+=("$pip_pkg")
      fi
    fi
  }
  check_py_dep "pyatspi" "AT-SPI2 (pyatspi)" "python3-pyatspi" ""
  check_py_dep "gi" "PyGObject (gi)" "python3-gi" ""
  check_py_dep "dbus_next" "D-Bus Next (dbus_next)" "python3-dbus-next" "dbus-next"
  check_py_dep "evdev" "evdev (hardware override)" "python3-evdev" "evdev"
else
  report_missing "Python 3" "python3 binary not found"
  APT_MISSING+=("python3")
fi

# 5. Wayland Portal restore token check (NEVER prints file contents)
if [[ -f "$PORTAL_TOKEN_FILE" ]]; then
  PERM="$(stat -c '%a' "$PORTAL_TOKEN_FILE" 2>/dev/null || echo 'unknown')"
  if [[ "$PERM" == "600" || "$PERM" == "400" ]]; then
    report_ok "Portal restore token" "Present at ${PORTAL_TOKEN_FILE} (mode ${PERM}; redacted)"
  else
    report_missing "Portal restore token" "Exists at ${PORTAL_TOKEN_FILE} with unsafe mode ${PERM} (must be 0600)"
    echo "  -> Fix permissions: chmod 600 \"${PORTAL_TOKEN_FILE}\""
  fi
else
  report_missing "Portal restore token" "Not granted yet (${PORTAL_TOKEN_FILE})"
  NEEDS_PORTAL_GRANT=1
fi

echo ""
echo "Summary: PASS=${OK_COUNT}  MISSING=${MISSING_COUNT}"

if [[ "$MISSING_COUNT" -gt 0 ]]; then
  echo ""
  echo "Copy-paste remediation for missing items (no changes applied by --check):"
  if [[ "$NEEDS_INPUT_GROUP" -eq 1 ]]; then
    echo "  sudo usermod -aG input \"${CURRENT_USER}\"   # log out and back in to take effect"
  fi
  if [[ "$NEEDS_VIDEO_GROUP" -eq 1 ]]; then
    echo "  sudo usermod -aG video \"${CURRENT_USER}\"   # log out and back in for brightness control"
  fi
  if [[ ${#APT_MISSING[@]} -gt 0 ]]; then
    # Deduplicate apt package list while preserving order
    DEDUP_APT="$(printf '%s\n' "${APT_MISSING[@]}" | awk '!seen[$0]++' | tr '\n' ' ' | sed 's/[[:space:]]*$//')"
    echo "  sudo apt update && sudo apt install -y ${DEDUP_APT}"
  fi
  if [[ ${#PIP_MISSING[@]} -gt 0 ]]; then
    DEDUP_PIP="$(printf '%s\n' "${PIP_MISSING[@]}" | awk '!seen[$0]++' | tr '\n' ' ' | sed 's/[[:space:]]*$//')"
    echo "  python3 -m pip install --user ${DEDUP_PIP}   # if unavailable in apt"
  fi
  if [[ "$NEEDS_SOCKET_HINT" -eq 1 ]]; then
    echo "  # Ensure openultron-ydotoold.service is active and grants socket access to uid ${UID_NUM}"
  fi
  if [[ "$NEEDS_PORTAL_GRANT" -eq 1 ]]; then
    echo "  python3 local_agent/wayland_portal_bridge.py --grant   # one-time GNOME Wayland ScreenCast + RemoteDesktop grant"
  fi
fi

if [[ "$STRICT" -eq 1 && "$MISSING_COUNT" -gt 0 ]]; then
  exit 1
fi
exit 0
