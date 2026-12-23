# ULTRON — Ubuntu Host Validation Guide

This guide covers validating ULTRON's Universal Voice OS integration on the target **Ubuntu 26.04 LTS (GNOME / Wayland)** desktop using the safe, read-only-by-default script `scripts/ultron-universal-voice-host-test.sh`.

## 1. Prerequisites (Manual, User-Managed)

Do **not** run the validation script as `root`. Confirm on the Ubuntu host:

- Active GNOME Wayland desktop session (`echo $XDG_SESSION_TYPE` -> `wayland`).
- Node.js, npm, Python 3, `ffmpeg`, and `curl` installed.
- Local Linux desktop agent running on `http://127.0.0.1:47821`.
- Optional hardware/desktop packages installed manually by the user:
  - `ydotool` + `openultron-ydotoold.service`
  - `pipewire-pulse` / `wireplumber` (`pactl`, `wpctl`)
  - `libglib2.0-bin` (`gdbus`) for XDG Desktop Portal checks
  - `python3-gi`, `python3-pyatspi`, `python3-evdev`, `python3-pil`, and optional `aiortc`
- Private secrets file `~/.config/ultron/secrets.env` owned by the desktop user with mode `0600`.

## 2. Step 1 — Read-Only Validation (Default)

```bash
chmod +x scripts/ultron-universal-voice-host-test.sh
bash scripts/ultron-universal-voice-host-test.sh
```

What it verifies without mutating the system:
- OS and Wayland session detection
- Core runtimes (`node`, `npm`, `python3`, `ffmpeg`, `curl`)
- `ydotool`, `gst-launch-1.0`, `pactl`, `wpctl`, `gdbus` availability
- `openultron-ydotoold.service` status and UNIX socket rw permissions
- Python modules (`gi`, `pyatspi`, `evdev`, `aiortc`, `PIL`)
- `~/.config/ultron/secrets.env` ownership & permissions (**never reads contents**)
- PipeWire/PulseAudio input sources and output sinks
- Backend `/health` (HTTP 200), auth gates (HTTP 401), and local Linux agent reachability

## 3. Step 2 — Interactive Physical Validation (Opt-In)

Once the backend and local Linux agent are running inside your Wayland session:

```bash
bash scripts/ultron-universal-voice-host-test.sh --interactive
```

Guided interactive prompts confirm:
1. English, Tamil, and Tanglish microphone STT in Companion UI.
2. Spoken TTS clarity and immediate barge-in stop/interrupt behavior.
3. XDG Desktop Portal screen-capture permission prompt and live frames.
4. Approved pointer move, focus, and typing actions.
5. Emergency stop cancelling active UAE tasks, terminal jobs, and speech.

## 4. Environment Overrides

```bash
ULTRON_BASE_URL=http://127.0.0.1:3000 \
ULTRON_AGENT_URL=http://127.0.0.1:47821 \
bash scripts/ultron-universal-voice-host-test.sh
```

## 5. Interpreting Results

- `PASS`: Verified directly on this host.
- `FAIL`: Remediation required (script exits non-zero).
- `WARNING`: Non-blocking mismatch (e.g., non-Ubuntu OS, `ULTRON_REQUIRE_AUTH=0`).
- `NOT TESTED`: Hardware, package, or interactive check not available or skipped.
