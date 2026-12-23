#!/usr/bin/env bash
# ==============================================================================
# ULTRON — Universal Voice OS Interactive Ubuntu Host Validation Script
# ==============================================================================
# Target: Ubuntu 26.04 LTS (GNOME / Wayland)
# Safety guarantees:
#   - Read-only by default (no installs, no service mutations, no input injection)
#   - Refuses to run as root (must run as the interactive desktop user)
#   - Never prints API keys, tokens, or contents of ~/.config/ultron/secrets.env
#   - Interactive pointer/key/app-launch checks require explicit --interactive opt-in
#   - Outputs honest PASS / FAIL / WARNING / NOT TESTED statuses
# ==============================================================================

set -u

INTERACTIVE=0
ULTRON_BASE_URL="${ULTRON_BASE_URL:-http://127.0.0.1:3000}"
AGENT_URL="${ULTRON_AGENT_URL:-http://127.0.0.1:47821}"
SECRETS_FILE="${HOME}/.config/ultron/secrets.env"

for arg in "$@"; do
  case "$arg" in
    --interactive)
      INTERACTIVE=1
      ;;
    --help|-h)
      cat <<EOF
Usage: $0 [--interactive]

Modes:
  (default)       Read-only host environment, service, audio, portal, and API check.
  --interactive   Adds guided opt-in checks (mic/speaker confirmation, Wayland capture prompt,
                  safe launch/focus prompt, emergency stop confirmation). Requires explicit user yes.

Environment overrides:
  ULTRON_BASE_URL   Backend URL (default: http://127.0.0.1:3000)
  ULTRON_AGENT_URL  Local Linux agent URL (default: http://127.0.0.1:47821)
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (use --help for usage)" >&2
      exit 2
      ;;
  esac
done

if [ "$(id -u)" -eq 0 ]; then
  echo "[FAIL] Do not run this validation script as root. Run as your normal Ubuntu desktop user." >&2
  exit 1
fi

PASS_COUNT=0
FAIL_COUNT=0
WARN_COUNT=0
NOT_TESTED_COUNT=0

record() {
  local status="$1"
  local label="$2"
  local detail="$3"
  printf '[%-10s] %-42s %s\n' "$status" "$label" "$detail"
  case "$status" in
    PASS) PASS_COUNT=$((PASS_COUNT + 1)) ;;
    FAIL) FAIL_COUNT=$((FAIL_COUNT + 1)) ;;
    WARNING) WARN_COUNT=$((WARN_COUNT + 1)) ;;
    "NOT TESTED") NOT_TESTED_COUNT=$((NOT_TESTED_COUNT + 1)) ;;
  esac
}

echo "=============================================================================="
echo "ULTRON Universal Voice OS — Host Validation ($(date -u '+%Y-%m-%dT%H:%M:%SZ'))"
echo "Mode: $([ "$INTERACTIVE" -eq 1 ] && echo "INTERACTIVE (opt-in prompts enabled)" || echo "READ-ONLY (default)")"
echo "=============================================================================="
echo ""

# --- 1. OS & Display Session ---
if [ -r /etc/os-release ]; then
  # Read only PRETTY_NAME without sourcing arbitrary shell code
  OS_PRETTY=$(grep -E '^PRETTY_NAME=' /etc/os-release | head -n1 | cut -d= -f2- | tr -d '"')
  if echo "$OS_PRETTY" | grep -qi "Ubuntu"; then
    record "PASS" "Operating System" "$OS_PRETTY"
  else
    record "WARNING" "Operating System" "Non-Ubuntu host detected: ${OS_PRETTY:-unknown}"
  fi
else
  record "WARNING" "Operating System" "/etc/os-release not readable"
fi

SESSION_TYPE="${XDG_SESSION_TYPE:-unset}"
DESKTOP_ENV="${XDG_CURRENT_DESKTOP:-unset}"
if [ -n "${WAYLAND_DISPLAY:-}" ] || [ "$SESSION_TYPE" = "wayland" ]; then
  record "PASS" "Wayland Display Session" "XDG_SESSION_TYPE=${SESSION_TYPE} WAYLAND_DISPLAY=${WAYLAND_DISPLAY:-unset} DESKTOP=${DESKTOP_ENV}"
else
  record "NOT TESTED" "Wayland Display Session" "No active Wayland display (XDG_SESSION_TYPE=${SESSION_TYPE}, DISPLAY=${DISPLAY:-unset})"
fi

# --- 2. Core Runtimes ---
for bin in node npm python3 ffmpeg curl; do
  if command -v "$bin" >/dev/null 2>&1; then
    record "PASS" "Runtime: $bin" "$(command -v "$bin")"
  else
    record "WARNING" "Runtime: $bin" "Not installed on PATH"
  fi
done

# --- 3. Linux Desktop, Input & Media Dependencies (Read-Only) ---
check_bin() {
  local bin="$1"
  local label="$2"
  local hint="$3"
  if command -v "$bin" >/dev/null 2>&1; then
    record "PASS" "$label" "$(command -v "$bin")"
  else
    record "NOT TESTED" "$label" "Absent — $hint"
  fi
}

check_bin "ydotool" "ydotool CLI" "Install ydotool and enable openultron-ydotoold.service for Wayland input"
check_bin "gst-launch-1.0" "GStreamer (gst-launch-1.0)" "Optional: install gstreamer1.0-tools + plugins for WebRTC pipelines"
check_bin "pactl" "PulseAudio/PipeWire CLI (pactl)" "Install pipewire-pulse / pulseaudio-utils for mic/speaker diagnostics"
check_bin "wpctl" "WirePlumber CLI (wpctl)" "Install wireplumber for PipeWire audio routing checks"
check_bin "gdbus" "D-Bus Portal CLI (gdbus)" "Install libglib2.0-bin to inspect XDG Desktop Portal services"

if command -v systemctl >/dev/null 2>&1; then
  if systemctl is-active --quiet openultron-ydotoold.service 2>/dev/null; then
    record "PASS" "Service: openultron-ydotoold.service" "active"
  elif systemctl --user is-active --quiet openultron-ydotoold.service 2>/dev/null; then
    record "PASS" "Service: openultron-ydotoold.service" "active (user unit)"
  else
    record "NOT TESTED" "Service: openultron-ydotoold.service" "Not active or not installed in this environment"
  fi
else
  record "NOT TESTED" "Service: openultron-ydotoold.service" "systemctl not available"
fi

YDO_SOCK=""
for sock in "${YDOTOOL_SOCKET:-}" "/run/openultron-ydotoold/$(id -u).sock" "/run/openultron-ydotoold/1000.sock" "/run/ydotoold.sock"; do
  if [ -n "$sock" ] && [ -S "$sock" ]; then
    YDO_SOCK="$sock"
    break
  fi
done
if [ -n "$YDO_SOCK" ]; then
  if [ -r "$YDO_SOCK" ] && [ -w "$YDO_SOCK" ]; then
    record "PASS" "ydotoold Socket" "Readable/writable: $YDO_SOCK"
  else
    record "WARNING" "ydotoold Socket" "Exists but not rw for current user: $YDO_SOCK"
  fi
else
  record "NOT TESTED" "ydotoold Socket" "No ydotoold UNIX socket found"
fi

# --- 4. Python Accessibility & Real-Time Media Libraries ---
if command -v python3 >/dev/null 2>&1; then
  check_py() {
    local mod="$1"
    local label="$2"
    if python3 -c "import ${mod}" >/dev/null 2>&1; then
      record "PASS" "Python module: $label" "importable"
    else
      record "NOT TESTED" "Python module: $label" "not installed"
    fi
  }
  check_py "gi" "PyGObject (gi)"
  check_py "pyatspi" "AT-SPI (pyatspi)"
  check_py "evdev" "evdev"
  check_py "aiortc" "aiortc (WebRTC)"
  check_py "PIL" "Pillow (PIL)"
fi

# --- 5. Secrets File Permission Check (NEVER reads or prints values) ---
if [ -e "$SECRETS_FILE" ]; then
  PERM=$(stat -c '%a' "$SECRETS_FILE" 2>/dev/null || echo "unknown")
  OWNER_UID=$(stat -c '%u' "$SECRETS_FILE" 2>/dev/null || echo "unknown")
  if [ "$OWNER_UID" != "$(id -u)" ]; then
    record "FAIL" "Secrets file ownership" "Expected UID $(id -u), got $OWNER_UID (chmod 0600 & chown required)"
  elif [ "$PERM" = "600" ] || [ "$PERM" = "400" ]; then
    record "PASS" "Secrets file permissions" "${SECRETS_FILE} mode=${PERM} (contents not read)"
  else
    record "FAIL" "Secrets file permissions" "Mode is ${PERM}; run: chmod 600 ${SECRETS_FILE}"
  fi
else
  record "NOT TESTED" "Secrets file permissions" "${SECRETS_FILE} not present (use env vars or create with mode 0600)"
fi

# --- 6. Audio Devices (Read-Only) ---
if command -v pactl >/dev/null 2>&1 && [ -n "${XDG_RUNTIME_DIR:-}" ]; then
  SOURCES=$(pactl list short sources 2>/dev/null | wc -l | tr -d ' ')
  SINKS=$(pactl list short sinks 2>/dev/null | wc -l | tr -d ' ')
  if [ "${SOURCES:-0}" -gt 0 ]; then
    record "PASS" "Audio input sources" "${SOURCES} source(s) detected"
  else
    record "WARNING" "Audio input sources" "No PipeWire/PulseAudio input sources found"
  fi
  if [ "${SINKS:-0}" -gt 0 ]; then
    record "PASS" "Audio output sinks" "${SINKS} sink(s) detected"
  else
    record "WARNING" "Audio output sinks" "No PipeWire/PulseAudio output sinks found"
  fi
else
  record "NOT TESTED" "Audio devices (PipeWire/PulseAudio)" "pactl or XDG_RUNTIME_DIR unavailable"
fi

# --- 7. ULTRON Backend & Auth-Gating Smoke Checks ---
if command -v curl >/dev/null 2>&1; then
  HEALTH_CODE=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "${ULTRON_BASE_URL}/health" 2>/dev/null || echo "000")
  if [ "$HEALTH_CODE" = "200" ]; then
    record "PASS" "Backend /health" "HTTP 200 at ${ULTRON_BASE_URL}/health"
    for ep in "/v1/voice/context" "/v1/uae/registry" "/v1/reliability/health" "/v1/readiness/report" "/v1/realtime/environment" "/v1/engineering/intelligence"; do
      CODE=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "${ULTRON_BASE_URL}${ep}" 2>/dev/null || echo "000")
      if [ "$CODE" = "401" ]; then
        record "PASS" "Auth gate: ${ep}" "HTTP 401 (unauthenticated access rejected)"
      elif [ "$CODE" = "200" ]; then
        record "WARNING" "Auth gate: ${ep}" "HTTP 200 (check if ULTRON_REQUIRE_AUTH=0 is intentional)"
      else
        record "FAIL" "Auth gate: ${ep}" "Unexpected HTTP ${CODE}"
      fi
    done
  else
    record "NOT TESTED" "Backend /health" "Server not reachable at ${ULTRON_BASE_URL} (HTTP ${HEALTH_CODE})"
  fi

  AGENT_CODE=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 "${AGENT_URL}/v1/health" 2>/dev/null || echo "000")
  if [ "$AGENT_CODE" = "200" ] || [ "$AGENT_CODE" = "401" ]; then
    record "PASS" "Local Linux Agent" "Reachable at ${AGENT_URL} (HTTP ${AGENT_CODE})"
  else
    record "NOT TESTED" "Local Linux Agent" "Not running or not reachable at ${AGENT_URL}"
  fi
fi

# --- 8. Opt-In Interactive Physical Checks ---
echo ""
if [ "$INTERACTIVE" -eq 1 ]; then
  echo "--- Interactive Physical Hardware Checks (Explicit User Confirmation) ---"
  prompt_confirm() {
    local label="$1"
    local question="$2"
    printf '\n%s\nEnter result [p=PASS / f=FAIL / s=SKIP]: ' "$question"
    read -r ans || ans="s"
    case "$ans" in
      p|P) record "PASS" "$label" "Confirmed by interactive user" ;;
      f|F) record "FAIL" "$label" "Reported failed by interactive user" ;;
      *) record "NOT TESTED" "$label" "Skipped by user" ;;
    esac
  }
  prompt_confirm "Voice STT (EN/Tamil/Tanglish)" "Speak a short test phrase in English, Tamil, and Tanglish inside the Companion UI."
  prompt_confirm "Voice TTS & Barge-In Interrupt" "Confirm spoken reply plays clearly and stops immediately when you click Stop or speak."
  prompt_confirm "Wayland Screen Capture Portal" "Confirm XDG Desktop Portal permission prompt appears and returns live frames."
  prompt_confirm "Desktop Control (move/click/type)" "Confirm pointer move, safe focus, and typing work only after approval."
  prompt_confirm "Emergency Stop Interlock" "Trigger emergency stop and verify UAE tasks, terminal jobs, and speech halt immediately."
else
  record "NOT TESTED" "Voice STT (EN/Tamil/Tanglish)" "Re-run with --interactive on Ubuntu host with microphone"
  record "NOT TESTED" "Voice TTS & Barge-In Interrupt" "Re-run with --interactive on Ubuntu host with speakers"
  record "NOT TESTED" "Wayland Screen Capture Portal" "Re-run with --interactive inside GNOME Wayland session"
  record "NOT TESTED" "Desktop Control (move/click/type)" "Re-run with --interactive with local agent paired"
  record "NOT TESTED" "Emergency Stop Interlock" "Re-run with --interactive with active task test"
fi

# --- Summary ---
echo ""
echo "=============================================================================="
echo "Summary: PASS=${PASS_COUNT}  FAIL=${FAIL_COUNT}  WARNING=${WARN_COUNT}  NOT TESTED=${NOT_TESTED_COUNT}"
echo "=============================================================================="
echo "Remediation hints:"
echo "  - If secrets.env failed mode check: chmod 600 ~/.config/ultron/secrets.env"
echo "  - If Wayland/audio/ydotool are NOT TESTED: run inside Ubuntu 26.04 GNOME Wayland."
echo "  - If backend auth gates returned HTTP 200: set ULTRON_REQUIRE_AUTH=1."
echo "=============================================================================="

if [ "$FAIL_COUNT" -gt 0 ]; then
  exit 1
fi
exit 0
