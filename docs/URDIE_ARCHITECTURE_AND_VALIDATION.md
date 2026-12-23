# ULTRON Real-Time Desktop Intelligence Engine (URDIE)

## Architecture Overview

```text
+-------------------------------------------------------------------------+
| React / Tauri Voice Command Center (CompanionPage + UrdieRealtimePanel) |
|  - Explicit getDisplayMedia() + getUserMedia() consent gates            |
|  - Browser RTCPeerConnection + reliable RTCDataChannel ("urdie-actions")|
|  - 0-1000 Virtual Cursor Preview & pointer-events-none Canvas Overlays  |
|  - Takeover ("I Take Control"), E-Stop, Hangup, Live Latency Telemetry  |
+------------------------------+------------------------------------------+
                               | HTTP JSON Signaling + SSE (/v1/realtime)
                               v
+-------------------------------------------------------------------------+
| Express / TypeScript URDIE Engine (server/urdieRouter.ts, urdieEngine.ts)|
|  - User-isolated sessions, consent enforcement, audit logging           |
|  - SDP/ICE/Codec Negotiation (H.264 -> VP8 -> VP9, Opus) + Adaptive FPS |
|  - Bounded Frame Deduplication (SHA-256) & Stale-Frame Detection        |
|  - Strict 17-Verb Protocol Validator + Duplicate/Expired Rejection      |
|  - Local Pre-Execution Safety Interlock (L1/L2/L3 + Protected Paths)    |
|  - Provider Adapter Layer (Gemini / NVIDIA NIM / Ollama sampled adapter)|
|  - Real-Time Interruption & Independent Emergency Stop                  |
+---------------+-------------------------------------+-------------------+
                |                                     |
                v                                     v
+-------------------------------+     +-----------------------------------+
| Existing ULTRON Subsystems    |     | Ubuntu 26.04 Host Linux Agent     |
| - Companion Linux Bridge      |     | - local_agent/ultron_linux_agent  |
| - UAE / UVIB / IntentRouter   |     | - local_agent/urdie_linux_media.py|
| - PermissionManager & Audit   |     | - PipeWire + XDG Portal + GStream |
| - PersistentMemoryStore       |     | - ydotool + AT-SPI + evdev probe  |
+-------------------------------+     +-----------------------------------+
```

## Ubuntu 26.04 Host Validation Checklist (NOT executed in cloud container)

1. Verify GNOME/Wayland session: `echo "$XDG_SESSION_TYPE $WAYLAND_DISPLAY"`.
2. Probe Linux media/input capabilities: `python3 local_agent/urdie_linux_media.py --probe`.
3. Install optional Ubuntu packages as needed: `pipewire wireplumber gstreamer1.0-tools gstreamer1.0-plugins-good gstreamer1.0-plugins-ugly gstreamer1.0-vaapi python3-pyatspi python3-evdev wl-clipboard`.
4. Confirm `openultron-ydotoold.service` is active and socket permissions allow non-root local user access.
5. Run `python3 local_agent/urdie_linux_media.py --benchmark` on host hardware.
6. Test real browser screen sharing, Opus mic activation, dual cursor preview vs approved system click, physical mouse/keyboard takeover, and independent Emergency Stop.
7. Test VAAPI hardware H.264 encoding availability (`gst-inspect-1.0 vaapih264enc`) before enabling hardware acceleration.

## Installation & Rollback

- **Additive Only**: Existing `src/ultron/`, `scripts/start-ultron-linux.sh`, `openultron-ydotoold.service`, `~/.config/ultron/secrets.env`, and `local_agent/ultron_linux_agent.py` are untouched.
- **Archive**: `urdie-additive-upgrade.tar.gz` (verified by `urdie-additive-upgrade.tar.gz.sha256`).
- **Rollback**: Remove `/v1/realtime` mount from `server.ts`, remove `<UrdieRealtimePanel />` from `frontend/src/pages/CompanionPage.tsx`, and delete the added `urdie*` files.
