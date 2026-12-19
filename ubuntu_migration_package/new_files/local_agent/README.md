# Ultron Local Linux Desktop Agent

This standalone Python 3 agent runs on your host Linux desktop (GNOME/Wayland or X11) and bridges authorized local desktop operations to the Ultron web companion.

Google AI Studio's browser preview cannot directly capture your host desktop, read Linux AT-SPI accessibility trees, or control native GNOME apps. Pairing this loopback-only agent unlocks full hybrid desktop control while keeping strict safety boundaries.

## Security Model

- **Loopback-only binding**: Refuses to listen on `0.0.0.0`; only accepts `127.0.0.1` / `localhost`.
- **Bearer token authentication**: Generates a random 256-bit pairing token on startup and checks it in constant time (`hmac.compare_digest`).
- **Strict Origin allowlist**: Accepts only loopback origins, `*.run.app` preview origins, or explicitly set `ULTRON_ALLOWED_ORIGINS`. Never sends `Access-Control-Allow-Origin: *`.
- **No arbitrary shell execution**: Every desktop tool runs via `subprocess` with `shell=False` and validated arguments.
- **Ephemeral screen capture**: Screenshots and OCR temporary PNGs are unlinked immediately after reading into memory.
- **Home-directory confinement**: Document search, open, and trash operations are confined strictly to `$HOME`.
- **Instant Stop (`/v1/stop`)**: Cancels active tasks and terminates tracked subprocesses immediately.

## Recommended Linux Dependencies (Ubuntu / Fedora / Arch)

Install only the utilities you want to enable; the agent probes installed tools at `/v1/capabilities` and reports unavailable ones honestly:

```bash
# Ubuntu / Debian (GNOME + Wayland/X11)
sudo apt update
sudo apt install -y \
  gnome-screenshot \
  tesseract-ocr tesseract-ocr-tam \
  wl-clipboard xclip \
  playerctl brightnessctl \
  ydotool xdotool wmctrl \
  python3-pyatspi
```

For GNOME Accessibility Tree (`inspect_accessibility`), enable GNOME toolkit accessibility:

```bash
gsettings set org.gnome.desktop.interface toolkit-accessibility true
```

## Running the Agent

```bash
python3 local_agent/ultron_linux_agent.py
```

The agent prints its loopback URL (`http://127.0.0.1:47821`) and single-session pairing token. Enter both inside Ultron **Companion → Desktop Bridge** (or set `ULTRON_AGENT_URL` and `ULTRON_AGENT_TOKEN` in your local server environment).

## Running Agent Automated Tests

```bash
python3 -m unittest local_agent/test_agent.py
```
