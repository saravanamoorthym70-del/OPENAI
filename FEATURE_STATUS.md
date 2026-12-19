# Ultron feature status

**Last audited:** 2026-12-17. A source implementation alone is not a PASS. Real microphone, account, service, and desktop checks are recorded as untested unless explicitly run.

Legend: **Fully working** = validated for the stated scope; **Partially working** = implementation exists with known gaps or incomplete validation; **Broken** = known failure; **Not implemented** = no implementation found; **Requires external service** = depends on a provider/account/device.

| Area | Status | Evidence / limits |
|---|---|---|
| React voice HUD and local API | Partially working | Build succeeds; restored local `/ultron` and `/health` returned 200. A typed stop command was exercised in the live browser page and showed “Stopped. You have control.” Microphone capture and audible interruption remain untested. |
| OmniRoute cloud chat | Requires external service | A live `ultron-free` reply succeeded in this session; depends on OmniRoute, internet, quota, and configured provider key. HUD reports gateway health separately from provider/model success. |
| Groq as OmniRoute chat provider | Requires external service | Routing comes from OmniRoute configuration; current live response succeeded, but provider/model diagnostics are not yet exposed in Ultron. |
| Ollama/local LLM | Fully working for text chat | Installed `openultron-ollama.service` binds loopback only. A live Ultron reply succeeds using `qwen3.5:2b`; local requests disable extended reasoning because it previously consumed the response budget. CPU inference is used; GPU acceleration is not enabled. |
| Provider auto-selection and failover | Partially working | HUD now offers cloud, local-only, and auto. Local mode is live-verified; auto fallback is tested before any cloud text, while deliberate live cloud interruption/fallback is not yet exercised. |
| Browser speech recognition | Requires external service | Default HUD choice; result deduplication fixed; vendor service/network and browser language support required. Physical mic test not run. |
| Groq Whisper speech-to-text | Requires external service | Completed-clip upload route exists. Not continuous audio streaming; not verified with the user's microphone/key on this pass. |
| Local Faster-Whisper speech-to-text | Partially working | `/v1/speech/health` returned `available=true`; local transcription of a generated Flite utterance returned text through the Ultron API. Recognition of a live microphone utterance is not tested. |
| Faster-Whisper model discovery/selection | Partially working | Framework discovery exists; HUD does not provide a general model/device chooser or complete diagnostics. |
| VAD and endpointing | Partially working | Browser HUD fallback has RMS thresholds, silence endpoint, and maximum utterance. Browser SpeechRecognition uses its own segmentation; calibration/noise behavior untested. |
| Duplicate transcript prevention | Partially working | Cumulative result indices are consumed once; an exact replay is gated for 0.9 seconds across recognizer restarts. Unit tests pass. Live mic testing remains. |
| Conversation turn management / follow-up | Partially working | Wake word, follow-up window, interruption, and resume logic present; real conversation test not run. |
| Barge-in and interruption | Partially working | Stop now reaches the backend and invalidates the active conversation generation; a new turn supersedes the old one, and stopping can cancel that conversation's pending approval. UI stop was verified live in the browser. Hardware voice barge-in, global GNOME hotkey, and interruption during a live tool execution remain untested. |
| TTS options | Partially working | Browser speech, Ultron server voice, Kokoro and framework backends exist. Actual device playback and all failure recovery paths not tested. |
| Streaming AI replies | Partially working | Brain uses streaming events and sentences can be spoken incrementally; time-to-first-audio and cancellation were not measured. |
| Microphone selection/diagnostics | Partially working | HUD now lists browser audio inputs after permission, supports selecting a device, reports connection/permission errors, and falls back to default if a saved device disappears. Build and helper tests pass; the browser device selector itself is not manually UI-verified. A one-second ALSA capture to `/dev/null` succeeded. |
| Input level indicator | Partially working | HUD has analyser-driven visualization; no measured calibration or clipping diagnostics. |
| Noise reduction | Partially working | Browser capture requests browser echo cancellation/noise suppression/auto gain; effectiveness depends on browser/device and is untested. |
| Linux application launching | Partially working | Linux `.desktop` launch path exists; per-app launch tests not run. |
| Linux desktop typing/clicking/scrolling | Partially working | Private ydotoold socket is active. Keyboard typing into a temporary Wayland dialog was verified. Fixed ydotool click sequencing; a real click test did not produce conclusive evidence, so mouse clicks remain unverified. |
| Wayland diagnostics and recovery | Partially working | Permission errors now explain expected ydotool setup; no live service health recovery/status panel. |
| Window management/active-window detection/clipboard | Partially working | Some general/browser tools exist; a complete Linux implementation for each requested operation is not confirmed. |
| Sensitive action confirmation | Partially working | Brain approval flow and tool safeguards exist; every Linux/browser action path needs full adversarial and integration validation. |
| Emergency stop | Partially working | GNOME `Ctrl+Alt+Shift+Esc` is registered. The safe stop script incremented Ultron's live interrupt generation; physical shortcut activation was not tested. |
| Screen sharing | Partially working | Browser `getDisplayMedia` is explicitly requested; browser permission and capture ending not physically tested here. |
| Screen frame analysis | Requires external service | User-opt-in frames sent periodically through OmniRoute to configured vision model; not continuous video and not validated against a live shared screen in this pass. |
| OCR / UI element grounding | Partially working | Vision model may describe/find a target; dedicated OCR pipeline and reliable element grounding are not confirmed. |
| Desktop overlay | Disabled fail-closed | HUD no longer offers the desktop overlay toggle; overlay API rejects requests to display it and clears stale state. Guidance remains in Ultron. Pointer pass-through is not claimed or tested on Wayland. |
| Web search | Requires external service | Tool exists; live end-to-end search and source-quality review remain untested. |
| Weather | Partially working | Live Open-Meteo call returned current conditions and forecast for Chennai. Depends on internet; geocoding ambiguity, outage, and non-English place cases are not tested. |
| Persistent reminders | Partially working | Reminder scheduler/store exists; restart persistence, edit/delete paths, notification delivery need verification. |
| Gmail read/draft | Requires external service | IMAP and Gmail connector implementations exist. No Gmail credential variables or local cloud-keys file were present, so account access could not be attempted. Sending must remain explicitly confirmed. |
| Browser automation | Partially working | Bridge token/origin/host tests pass; the extension was not installed in the user's browser and real browser actions remain unverified. |
| Conversation memory | Partially working | OpenJarvis persistent memory and user facts exist; UI inspection/edit/delete/disable behavior for all requested memory types needs audit. |
| Auth/API key secrecy | Partially working | API key middleware uses constant-time comparison when configured; bridge pairing secret stays out of the URL. Generic API routes now reject foreign write origins and globally reject untrusted Host headers. Route-specific validation, rate limits, and deployment testing remain. No key values are included here. |
| Loopback/network restrictions | Partially working | Host validation applies globally. Localhost, configured CORS-origin hosts, and `OPENJARVIS_ALLOWED_HOSTS` are accepted. Non-loopback bind/deployment behavior has not been live-tested. |
| Privacy controls | Partially working | Screen share and frame analysis are opt-in; retention and all microphone/provider disclosures need user-facing documentation. |
| CPU/RAM/latency profile | Not tested | No profiling or latency measurements run. |
| Recovery after restart/provider failure | Partially working | launcher and provider fallbacks exist; full restart/failure matrix not exercised. |
| Sentinel page | Partially working | Three.js modules, required addons, and GLB are now local; production service worker precaches these assets. Sentinel HTML/modules/model return HTTP 200 from the local server. The embedded 3D render/browser-offline launch was not confirmed because the browser test timed out. |
| Provider status | Partially working | Endpoint reports OmniRoute health and Ollama models, configured model, and readiness without secrets. Live check found OmniRoute health and local `qwen3.5:2b`; health does not guarantee cloud quota or completion. |
| Test coverage | Partially working | Latest full backend server/speech/security and frontend test counts are recorded in TEST_REPORT.md. Physical mic/Wayland, account, and browser UI scenarios still need target-device validation. |
| WhatsApp action lifecycle | Code implemented; local channel not configured | Pending approvals remain bound to the action and conversation; exact WhatsApp commands require an available connected bridge, resolve a unique Baileys contact, and wait for a send acknowledgement. Live check on 2026-12-17: `/v1/channels` is empty, channel status is `not_configured`, `~/.openjarvis/config.toml` is absent, and Baileys dependencies are not installed. Account pairing and live send are blocked until channel setup. See TEST_REPORT.md. |

## Real-world validation checklist

| Check | Status |
|---|---|
| Voice input works on the user's microphone | NOT TESTED |
| Speech recognition works on that microphone | NOT TESTED |
| No duplicate transcripts | PARTIAL — deterministic browser result fix built; microphone test pending |
| AI responses work | PASS — live API request succeeded via current configured route |
| Spoken responses work through the user's output device | NOT TESTED |
| Speech interruption works on-device | NOT TESTED |
| Online AI works | PASS — live Ultron reply stream returned HTTP 200 |
| Offline AI works end to end | PASS — direct Ollama completion and Ultron local-mode stream returned text |
| Local speech recognition works | PASS on generated audio — a locally synthesized test phrase was transcribed by Faster-Whisper; live speech not tested |
| Microphone device selection works in HUD | NOT TESTED in browser UI; ALSA capture itself succeeds |
| Automatic provider selection works | PARTIAL — pre-output failover is unit-tested; live cloud interruption/fallback not tested |
| Linux applications launch | NOT TESTED |
| Keyboard automation works | PASS — ydotool entered text into a temporary Zenity Wayland dialog and the result matched |
| Mouse automation works | NOT TESTED — code sequencing fixed; live target click inconclusive |
| Wayland diagnostics work | PARTIAL — setup guidance in source; runtime test pending |
| Screen capture works with permission | NOT TESTED |
| Screen analysis works | NOT TESTED live; route exists |
| Overlay does not interfere with cursor | PARTIAL — desktop-wide overlay is disabled in UI/API; guidance stays in Ultron. No overlay window is installed or running. |
| Web search works | NOT TESTED in this phase |
| Weather works | PASS — live Open-Meteo result/forecast for Chennai; other locations and failure cases remain untested |
| Reminders persist and notify | PARTIAL — create/list/cancel and persistence pass with temporary SQLite; real scheduled notification delivery remains untested |
| Gmail integration works | BLOCKED — account credentials/authorization not available |
| Browser automation works | NOT TESTED end to end |
| Sensitive actions require confirmation | PARTIAL — code exists; complete test matrix pending |
| Credentials remain protected | PARTIAL — provider status omits keys; shared Host/origin and bridge auth tests pass. Remaining routes/connectors still need per-route review. |
| Application survives restart | PARTIAL — launcher was restarted and health endpoints came back; broader recovery matrix pending |
| Application recovers from provider failure | PARTIAL — automatic fallback policy unit-tested; no live cloud outage simulation |

Status labels intentionally stay conservative until the related validation is completed.

## Phase 2: Real-Time Desktop Vision & Computer Use (2026-12-18)

| Capability | AI Studio Browser Preview | Local Linux Desktop Agent (`ultron_linux_agent.py`) | Validation Status |
| --- | --- | --- | --- |
| Live Desktop Session (10 explicit states + See/Control indicators) | Implemented & live in `/companion` (`DesktopSessionBar`) | Syncs agent connection, pause, stop, and error states | **PASS (Automated + Preview)** |
| Authorized Screen Capture Pipeline (Full Screen / Selected Window, intervals, SHA-256 identical-frame dedup, `maxWidth=1024`, RAM release on Stop/End) | Browser `getDisplayMedia` preview + server dedup & ephemeral RAM buffer | GNOME/Wayland portal capture (`gnome-screenshot`/`grim`/`spectacle`), downscale, SHA-256 dedup | **PARTIAL** — Automated dedup/lifecycle tests pass; physical GNOME Wayland portal test pending (`WAYLAND_VALIDATION.md`) |
| Explicit Gemini Vision Privacy Gate (`Allow Gemini Vision` toggle + server `403` guard) | Enforced in UI and `/v1/companion/vision/analyze` | Never transmits frames without user authorization | **PASS (Automated + Preview)**; live Gemini response requires `GEMINI_API_KEY` |
| Structured Computer-Use Tool Registry (18 allowlisted tools, no arbitrary shell, validation, timeouts) | Validates args & honestly reports `requires_local_agent` in browser-only mode | Executes allowlisted tools with bounded concurrency (`BoundedSemaphore(4)`) & cancellation checks | **PASS (Automated Unit/HTTP)**; physical GNOME execution pending (`WAYLAND_VALIDATION.md`) |
| 4-Tier Semantic Element Targeting (`AT-SPI > App Semantic > OCR/Vision > Coordinate Fallback` + `<0.65` clarification) | Live lookup UI (`TaskExecutionPanel`) & server resolver | Local `pyatspi` + bounding-box & OCR matcher | **PASS (Automated Unit)**; live AT-SPI desktop matching pending physical Linux host |
| Live Task Execution State Machine (`IDLE → UNDERSTANDING → PLANNING → AWAITING_APPROVAL → EXECUTING → VERIFYING → COMPLETED / FAILED / CANCELLED`) | Live progress strip, error/recovery guidance, parameter-bound approvals | Step execution, verification, stale-frame (`409`) guard, and cancellation | **PASS (Automated + Preview)**; multi-step desktop runs require paired Linux host |
| User Control (Immediate Stop, Pause/Resume, Manual Takeover, Esc / Ctrl+Shift+X, stuck-key release) | Instant UI/server cancellation + manual input detection | `stop_all()` increments generation, terminates active procs, and releases stuck modifier/mouse inputs | **PARTIAL** — Automated tests pass; physical Wayland `ydotool` key-release test pending |
| Visual Guidance Overlay | In-app preview guidance only (explicitly does not pretend to draw over Wayland desktop) | No intrusive host desktop overlay | **PASS (Preview)** |
| Performance Profile (Intel Core i7-1185G7 / 32 GB RAM / Intel Iris Xe) | `1024px` downscale, manual default interval, single-frame RAM store, SHA-256 frame skip | Bounded semaphore (`4`), no heavy local vision models | **IMPLEMENTED** — Hardware profiling pending on physical i7-1185G7 host |

## Voice-to-Linux Desktop Action Execution Fix (2026-12-18)

| Capability | Status | Evidence / Limits |
| --- | --- | --- |
| Voice command intent parsing (`server/voiceCommandRouter.ts`) | **PASS (Automated)** | Parses relative/absolute/read brightness (English + Tamil/Tanglish), lock screen, clipboard copy/paste/read, open/find documents, launch apps, play/pause/next/prev/stop media, volume control, keyboard shortcuts, mouse clicks, and scrolling into validated allowlisted tool requests. |
| Voice pipeline to Local Linux Agent bridge (`/v1/ultron/reply/stream`, `/v1/companion/voice-command`) | **PASS (Automated E2E)** | Removed stubbed `"Understood: ... continuous voice pipeline is active"` fallback. Both Sentinel Voice HUD (`/ultron`) and Companion (`/companion`) execute structured desktop commands through the paired Local Linux Agent and fail closed when disconnected. |
| Verified Linux brightness control (`set_brightness_relative`, `set_brightness`, `get_brightness`) | **PASS (Automated Sysfs) / NOT TESTED on Physical Host** | Supports `/sys/class/backlight/*`, `brightnessctl`, and GNOME `gdbus` without `shell=True` or privileged shell commands; reads `before_percent`, applies clamped change, re-reads `after_percent`, and verifies `abs(after - target) <= 2`. Tested end-to-end against an isolated sysfs backlight interface (`500 -> 600` verified on disk) plus missing device, permission denied, invalid value, and verification-mismatch cases. **Physical host screen brightness was NOT changed from inside the AI Studio cloud container** — run `local_agent/ultron_linux_agent.py` on your Linux machine and pair it in Companion → Linux Bridge. |
| Real-time execution status stages in UI (`UltronPage` + `CompanionPage`) | **PASS (Automated + Build)** | Streams and renders `Command received`, `Command understood`, `Connecting to desktop`, `Executing action`, `Verifying result`, and terminal states (`Completed`, `Failed`, `Permission required`, `Local agent disconnected`). Never shows `Completed` unless verified. |

## Linux Mouse & Keyboard Control Integration (2026-12-18)

| Capability | Status | Evidence / Limits |
| --- | --- | --- |
| Structured `ydotool` mouse/keyboard tools (`move_mouse`, `click_element`, `double_click_element`, `right_click_element`, `type_text`, `press_key`, `scroll_screen`) | **PASS (Automated) / Pending Physical Confirmation** | Reuses `local_agent/ultron_linux_agent.py` with explicit `YDOTOOL_SOCKET` resolution (`/run/user/1000/.ydotool_socket` default), strict `rc != 0` failure handling (HTTP `422`), `ydotool_socket_ready` capability reporting, and stuck-modifier/button release (`key 29:0 42:0 56:0 125:0`, `click 0x80/0x81/0x82`) on failure, timeout, and `/v1/stop`. Physical host validation on Dell Latitude 5520 remains pending user confirmation. |
| Natural voice commands & compound browser search (`server/voiceCommandRouter.ts`) | **PASS (Automated E2E)** | Parses `"Move the mouse to the center."`, `"Move mouse to X, Y"`, `"Click here."`, `"Double-click this icon."`, `"Right-click here."`, `"Type Hello World."`, `"Type ULTRON REAL DESKTOP TEST."`, `"Press Enter."`, `"Scroll down."`, and 4-step `"Open the browser and search for Python."`. Dispatches through paired local agent and fails closed when disconnected. |
| Pre-click screen understanding & stale-frame guard (`server/companionRouter.ts`) | **PASS (Automated)** | Captures authorized frame → inspects AT-SPI tree (OCR fallback) → resolves target & confidence → asks clarification when unresolved/ambiguous → checks sensitive-target approval → re-captures SHA-256 and rejects stale coordinates before clicking. |
| Session controls & Safe Physical Validation UI (`DesktopSessionBar`, `DesktopBridgePanel`) | **PASS (Build + Automated)** | Adds visible `Start`, `Pause`/`Resume`, `Take Over` (`Take Control`), and `End Session` controls, live `ydotool` socket readiness, quick center-move/left-click buttons, and a user-confirmed 6-step physical validation checklist (never auto-marked complete). |

