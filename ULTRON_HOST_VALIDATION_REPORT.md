# ULTRON Host Validation Report (PRHV)

## 1. Cloud Build Container Run (`scripts/ultron-host-validation.sh .`)
Executed read-only diagnostics on **2026-12-22T12:50:56Z** inside the cloud build container:
- **Summary**: `PASS=9`, `FAIL=0`, `WARNING=2`, `NOT TESTED=8` -> **`PARTIALLY_READY`**
- **PASS (Container)**: Kernel version (`Linux 4.19.0-gvisor`), Python (`3.11.2`), Node.js (`v22.24.0`), Backend health (`127.0.0.1:3000/health`), Frontend (`127.0.0.1:3000/`), Disk space (`385908 MB free`), Memory (`2989 MB available of 4096 MB`), Project dependencies (`node_modules` present), Gemini key configured (`value hidden`).
- **WARNING (Container)**: Non-Ubuntu container OS (`Debian GNU/Linux 12`), optional NVIDIA fallback key not detected in container env.
- **NOT TESTED (Pending Real Ubuntu Host)**: GNOME Wayland session, Local Linux agent (`127.0.0.1:47821/v1/health`), `openultron-ydotoold.service`, `ydotool` socket (`/run/openultron-ydotoold/1000.sock`), PipeWire/Pulse audio devices, `/dev/snd` microphone permissions, `~/.config/ultron/secrets.env` (`0600`), optional Ollama.

## 2. Guided GNOME Wayland Desktop Validation Checklist (Ubuntu Host — PENDING)
Run on Dell Latitude 5520 with user authorization (`bash scripts/ultron-host-validation.sh --interactive ~/Documents/OpenUltron-Complete-Source`):

| Test Case | Expected Result | Actual Result | Host Status |
| :--- | :--- | :--- | :--- |
| Desktop screenshot capture (`grim`) | Valid non-empty screenshot returned; screen status reports `hasFreshFrame: true` | *Not run in container* | **PENDING** |
| Mouse movement (`ydotool`) | Cursor visibly moves to target screen coordinates | *Not run in container* | **PENDING** |
| Mouse click | Target UI control receives click and state updates | *Not run in container* | **PENDING** |
| Keyboard input | Characters typed cleanly into focused Wayland window | *Not run in container* | **PENDING** |
| Scrolling | Active document/page scrolls smoothly | *Not run in container* | **PENDING** |
| Drag and drop | Source element drags to drop target (risk gate enforced on sensitive labels) | *Not run in container* | **PENDING** |
| Window & app switching (`focus_window`) | Target GNOME Wayland window comes to foreground | *Not run in container* | **PENDING** |
| Application launching | Requested Linux desktop app launches cleanly on Wayland | *Not run in container* | **PENDING** |
| Desktop state observation + post-action verification | Screen hash mismatch halts stale click; post-action frame confirms change | *Not run in container* | **PENDING** |
| Emergency stop (`Ctrl+Shift+U` / voice stop all) | Active automation and terminal jobs halt immediately | *Not run in container* | **PENDING** |

## 3. Voice Validation Checklist (Ubuntu Host — PENDING)
| Check | Expected Result | Actual Result | Host Status |
| :--- | :--- | :--- | :--- |
| English STT & TTS | Speech transcribed accurately; spoken response audible | *Not run in container* | **PENDING** |
| Tamil STT & TTS | Tamil script transcribed & synthesized cleanly | *Not run in container* | **PENDING** |
| Tanglish STT | Mixed Tamil-English intents routed accurately | *Not run in container* | **PENDING** |
| Multi-turn voice & interruptions | Barge-in stops TTS and processes new request | *Not run in container* | **PENDING** |
| Duplicate-transcript suppression & Stop/Continue | Duplicate transcripts deduplicated; Stop/Continue honored | Text logic PASS; mic live test pending | **PENDING** |
| Microphone disconnection recovery | Graceful warning and recovery when USB/built-in mic reconnects | *Not run in container* | **PENDING** |

## 4. Measured Container Performance Snapshot
- Readiness API evaluation latency: measured < 50 ms in container (threshold: 250 ms).
- Host memory/CPU load & active UAE task counts: live-measured via `os.freemem()`/`os.loadavg()`.
- Desktop observation latency & voice round-trip latency: explicitly marked `not_measured` in container until Ubuntu host execution.
