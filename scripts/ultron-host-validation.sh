#!/usr/bin/env bash
# ==============================================================================
# ULTRON / OpenUltron — Production Readiness & Host Validation Runner (PRHV)
# ==============================================================================
# Default mode: STRICTLY READ-ONLY diagnostics.
# - Never installs packages automatically.
# - Never modifies system configuration or files.
# - Never restarts or stops services.
# - Never prints secrets, API keys, tokens, or raw environment variable values.
# - Never executes arbitrary shell commands from AI models.
#
# Optional mode: --interactive (separately approved per-test prompts for
# GNOME Wayland screenshot, input, microphone, and app switching validation).
# ==============================================================================

set -uo pipefail

INTERACTIVE=0
TARGET_DIR="${PWD}"
BACKEND_URL="${ULTRON_BACKEND_URL:-http://127.0.0.1:3000}"
AGENT_URL="${ULTRON_AGENT_URL:-http://127.0.0.1:47821}"
YDOTOOL_SOCK="${YDOTOOL_SOCKET:-/run/openultron-ydotoold/1000.sock}"
SECRETS_FILE="${HOME}/.config/ultron/secrets.env"

for arg in "$@"; do
  case "$arg" in
    --interactive) INTERACTIVE=1 ;;
    --help|-h)
      cat <<'USAGE'
Usage: bash scripts/ultron-host-validation.sh [--interactive] [repo-path]

Options:
  --interactive   Run separately approved interactive checks for desktop
                  screenshot, input, microphone, and application switching.
  --help, -h      Show this help text.
USAGE
      exit 0
      ;;
    *)
      if [[ -d "$arg" ]]; then
        TARGET_DIR="$arg"
      fi
      ;;
  esac
done

PASS_COUNT=0
FAIL_COUNT=0
WARN_COUNT=0
NOT_TESTED_COUNT=0

record() {
  local status="$1"
  local name="$2"
  local detail="$3"
  printf "[%-10s] %-34s %s\n" "$status" "$name" "$detail"
  case "$status" in
    PASS) PASS_COUNT=$((PASS_COUNT + 1)) ;;
    FAIL) FAIL_COUNT=$((FAIL_COUNT + 1)) ;;
    WARNING) WARN_COUNT=$((WARN_COUNT + 1)) ;;
    "NOT TESTED") NOT_TESTED_COUNT=$((NOT_TESTED_COUNT + 1)) ;;
  esac
}

has_env_key_in_file() {
  local file="$1"
  local key="$2"
  [[ -r "$file" ]] && grep -Eq "^[[:space:]]*(export[[:space:]]+)?${key}=[^[:space:]#]+" "$file"
}

echo "=================================================================="
echo " ULTRON Host Validation Runner (read-only diagnostics)"
echo " Timestamp : $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
echo " Repo Path : ${TARGET_DIR}"
echo " Mode      : $([[ "$INTERACTIVE" -eq 1 ]] && echo 'read-only + interactive prompts' || echo 'read-only')"
echo "=================================================================="
echo ""

# 1. Ubuntu version
if [[ -r /etc/os-release ]]; then
  os_pretty="$(grep -E '^PRETTY_NAME=' /etc/os-release | cut -d= -f2- | tr -d '"' || true)"
  if [[ "$os_pretty" == *"Ubuntu"* ]]; then
    record "PASS" "Ubuntu version" "$os_pretty"
  else
    record "WARNING" "Ubuntu version" "Non-Ubuntu OS detected: ${os_pretty:-unknown}"
  fi
else
  record "WARNING" "Ubuntu version" "/etc/os-release not readable"
fi

# 2. Kernel version
kernel_ver="$(uname -sr 2>/dev/null || echo 'unknown')"
record "PASS" "Kernel version" "$kernel_ver"

# 3. GNOME session type
session_type="${XDG_SESSION_TYPE:-unset}"
wayland_disp="${WAYLAND_DISPLAY:-unset}"
desktop_env="${XDG_CURRENT_DESKTOP:-unset}"
if [[ "$session_type" == "wayland" && "$wayland_disp" != "unset" ]]; then
  record "PASS" "GNOME Wayland session" "type=${session_type}, display=${wayland_disp}, desktop=${desktop_env}"
else
  record "NOT TESTED" "GNOME Wayland session" "type=${session_type}, display=${wayland_disp}, desktop=${desktop_env} (expected wayland on host)"
fi

# 4. Python & Node.js versions
if command -v python3 >/dev/null 2>&1; then
  py_ver="$(python3 --version 2>&1)"
  record "PASS" "Python version" "$py_ver"
else
  record "FAIL" "Python version" "python3 not found in PATH"
fi

if command -v node >/dev/null 2>&1; then
  node_ver="$(node --version 2>&1)"
  record "PASS" "Node.js version" "$node_ver"
else
  record "FAIL" "Node.js version" "node not found in PATH"
fi

# 5. Backend health
if command -v curl >/dev/null 2>&1; then
  if curl -fsS --max-time 3 "${BACKEND_URL}/health" >/dev/null 2>&1; then
    record "PASS" "Backend health" "${BACKEND_URL}/health responded 2xx"
  else
    record "WARNING" "Backend health" "${BACKEND_URL}/health not reachable (server may not be running)"
  fi

  # 6. Frontend availability
  if curl -fsS --max-time 3 "${BACKEND_URL}/" >/dev/null 2>&1; then
    record "PASS" "Frontend availability" "${BACKEND_URL}/ responded 2xx"
  elif [[ -f "${TARGET_DIR}/frontend/dist/index.html" ]]; then
    record "WARNING" "Frontend availability" "dist build present, live server not reachable"
  else
    record "WARNING" "Frontend availability" "Frontend not reachable and frontend/dist/index.html missing"
  fi

  # 7. Local Linux agent
  if curl -fsS --max-time 3 "${AGENT_URL}/v1/health" 2>/dev/null | grep -q '"ok"[[:space:]]*:[[:space:]]*true'; then
    record "PASS" "Local Linux agent" "${AGENT_URL}/v1/health returned ok:true"
  else
    record "NOT TESTED" "Local Linux agent" "${AGENT_URL}/v1/health unreachable or not ok:true"
  fi
else
  record "WARNING" "HTTP probes" "curl not installed; skipped backend/frontend/agent HTTP checks"
fi

# 8. ydotool systemd service
if command -v systemctl >/dev/null 2>&1; then
  if systemctl is-active --quiet openultron-ydotoold.service 2>/dev/null; then
    record "PASS" "ydotool systemd service" "openultron-ydotoold.service is active"
  else
    record "NOT TESTED" "ydotool systemd service" "openultron-ydotoold.service not active or inaccessible"
  fi
else
  record "NOT TESTED" "ydotool systemd service" "systemctl not available in this environment"
fi

# 9. ydotool socket
if [[ -S "$YDOTOOL_SOCK" ]]; then
  record "PASS" "ydotool socket" "Socket exists at ${YDOTOOL_SOCK}"
else
  record "NOT TESTED" "ydotool socket" "No socket found at ${YDOTOOL_SOCK}"
fi

# 10. Audio input/output devices
if command -v pactl >/dev/null 2>&1; then
  if pactl info >/dev/null 2>&1; then
    src_count="$(pactl list short sources 2>/dev/null | wc -l | tr -d ' ')"
    sink_count="$(pactl list short sinks 2>/dev/null | wc -l | tr -d ' ')"
    record "PASS" "Audio devices (PipeWire/Pulse)" "sources=${src_count}, sinks=${sink_count}"
  else
    record "NOT TESTED" "Audio devices (PipeWire/Pulse)" "Audio daemon not accessible in this session"
  fi
elif command -v arecord >/dev/null 2>&1 || command -v aplay >/dev/null 2>&1; then
  record "WARNING" "Audio devices (ALSA)" "ALSA tools present; pactl unavailable for full session check"
else
  record "NOT TESTED" "Audio devices" "No audio inspection utility available (pactl/arecord/aplay)"
fi

# 11. Microphone permissions (read-only group/device inspection)
if [[ -d /dev/snd ]]; then
  if [[ -r /dev/snd ]]; then
    record "PASS" "Microphone device perms" "/dev/snd readable by current user"
  else
    record "WARNING" "Microphone device perms" "/dev/snd exists but is not readable"
  fi
else
  record "NOT TESTED" "Microphone device perms" "/dev/snd not present in this environment"
fi

# 12. Disk space
avail_kb="$(df -Pk "$TARGET_DIR" 2>/dev/null | awk 'NR==2 {print $4}' || echo 0)"
avail_mb=$((avail_kb / 1024))
if [[ "$avail_mb" -ge 2048 ]]; then
  record "PASS" "Disk space" "${avail_mb} MB free on repo filesystem"
elif [[ "$avail_mb" -ge 512 ]]; then
  record "WARNING" "Disk space" "${avail_mb} MB free (recommend >= 2048 MB)"
else
  record "FAIL" "Disk space" "Only ${avail_mb} MB free (< 512 MB)"
fi

# 13. Memory availability
if [[ -r /proc/meminfo ]]; then
  mem_avail_kb="$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)"
  mem_total_kb="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)"
  mem_avail_mb=$((mem_avail_kb / 1024))
  mem_total_mb=$((mem_total_kb / 1024))
  if [[ "$mem_avail_mb" -ge 1024 ]]; then
    record "PASS" "Memory availability" "${mem_avail_mb} MB available of ${mem_total_mb} MB"
  else
    record "WARNING" "Memory availability" "${mem_avail_mb} MB available of ${mem_total_mb} MB (low)"
  fi
else
  record "NOT TESTED" "Memory availability" "/proc/meminfo not readable"
fi

# 14. Required project dependencies
if [[ -d "${TARGET_DIR}/node_modules" && -d "${TARGET_DIR}/frontend/node_modules" ]]; then
  record "PASS" "Project dependencies" "root node_modules and frontend/node_modules present"
elif [[ -d "${TARGET_DIR}/node_modules" ]]; then
  record "WARNING" "Project dependencies" "root node_modules present; frontend/node_modules missing"
else
  record "WARNING" "Project dependencies" "node_modules missing in ${TARGET_DIR}"
fi

# 15. Secrets file permissions (metadata only; contents NEVER printed)
if [[ -e "$SECRETS_FILE" ]]; then
  mode="$(stat -c '%a' "$SECRETS_FILE" 2>/dev/null || echo 'unknown')"
  if [[ "$mode" == "600" ]]; then
    record "PASS" "Secrets file permissions" "~/.config/ultron/secrets.env is mode 0600"
  else
    record "FAIL" "Secrets file permissions" "~/.config/ultron/secrets.env is mode ${mode} (expected 0600)"
  fi
else
  record "NOT TESTED" "Secrets file permissions" "~/.config/ultron/secrets.env not present"
fi

# 16. Configured AI provider presence (boolean ONLY — zero key values printed)
env_file="${TARGET_DIR}/.env"
gemini_set="no"
nvidia_set="no"
if [[ -n "${GEMINI_API_KEY:-}" ]] || has_env_key_in_file "$env_file" "GEMINI_API_KEY" || has_env_key_in_file "$SECRETS_FILE" "GEMINI_API_KEY"; then
  gemini_set="yes"
fi
if [[ -n "${NVIDIA_API_KEY:-}${NVIDIA_API_KEY_1:-}${NVIDIA_API_KEY_2:-}" ]] \
  || has_env_key_in_file "$env_file" "NVIDIA_API_KEY" \
  || has_env_key_in_file "$env_file" "NVIDIA_API_KEY_1" \
  || has_env_key_in_file "$SECRETS_FILE" "NVIDIA_API_KEY_1"; then
  nvidia_set="yes"
fi
if [[ "$gemini_set" == "yes" ]]; then
  record "PASS" "AI provider (Gemini primary)" "configured=yes (value hidden)"
else
  record "WARNING" "AI provider (Gemini primary)" "configured=no (key not detected)"
fi
if [[ "$nvidia_set" == "yes" ]]; then
  record "PASS" "AI provider (NVIDIA fallback)" "configured=yes (value hidden)"
else
  record "WARNING" "AI provider (NVIDIA fallback)" "configured=no (optional fallback key not detected)"
fi
if command -v curl >/dev/null 2>&1 && curl -fsS --max-time 2 "http://127.0.0.1:11434/api/tags" >/dev/null 2>&1; then
  record "PASS" "AI provider (Ollama optional)" "reachable at 127.0.0.1:11434"
else
  record "NOT TESTED" "AI provider (Ollama optional)" "not running (optional)"
fi

# Optional separately approved interactive host tests
if [[ "$INTERACTIVE" -eq 1 ]]; then
  echo ""
  echo "--- Separately Approved Interactive Validation ---"
  read -r -p "Authorize guided GNOME Wayland screenshot test? [y/N]: " ans_ss
  if [[ "$ans_ss" =~ ^[Yy]$ ]]; then
    if command -v grim >/dev/null 2>&1 && [[ -n "${WAYLAND_DISPLAY:-}" ]]; then
      out="/tmp/ultron-prhv-test-$$.png"
      if grim "$out" >/dev/null 2>&1 && [[ -s "$out" ]]; then
        record "PASS" "Interactive screenshot" "Captured frame successfully (removed temp file)"
        rm -f "$out"
      else
        record "FAIL" "Interactive screenshot" "grim capture failed"
        rm -f "$out"
      fi
    else
      record "NOT TESTED" "Interactive screenshot" "grim or WAYLAND_DISPLAY unavailable"
    fi
  else
    record "NOT TESTED" "Interactive screenshot" "Skipped (not authorized)"
  fi

  read -r -p "Authorize guided microphone recording check (2s)? [y/N]: " ans_mic
  if [[ "$ans_mic" =~ ^[Yy]$ ]]; then
    if command -v arecord >/dev/null 2>&1; then
      out="/tmp/ultron-prhv-mic-$$.wav"
      if arecord -d 2 -f cd "$out" >/dev/null 2>&1 && [[ -s "$out" ]]; then
        record "PASS" "Interactive microphone" "Recorded 2s sample successfully (removed temp file)"
        rm -f "$out"
      else
        record "FAIL" "Interactive microphone" "arecord failed"
        rm -f "$out"
      fi
    else
      record "NOT TESTED" "Interactive microphone" "arecord unavailable"
    fi
  else
    record "NOT TESTED" "Interactive microphone" "Skipped (not authorized)"
  fi

  read -r -p "Did you manually verify mouse/click/type/scroll/drag/app-switch via agent? [y/N]: " ans_input
  if [[ "$ans_input" =~ ^[Yy]$ ]]; then
    record "PASS" "Interactive desktop input" "User confirmed manual Wayland input validation"
  else
    record "NOT TESTED" "Interactive desktop input" "Manual Wayland input checklist still pending"
  fi
fi

echo ""
echo "=================================================================="
printf " Summary: PASS=%d  FAIL=%d  WARNING=%d  NOT TESTED=%d\n" \
  "$PASS_COUNT" "$FAIL_COUNT" "$WARN_COUNT" "$NOT_TESTED_COUNT"
if [[ "$FAIL_COUNT" -gt 0 ]]; then
  echo " Overall: FAIL (resolve failed checks before deployment)"
  exit 1
elif [[ "$NOT_TESTED_COUNT" -gt 0 ]]; then
  echo " Overall: PARTIALLY_READY (complete pending host checks on Ubuntu)"
else
  echo " Overall: PASS"
fi
echo "=================================================================="
