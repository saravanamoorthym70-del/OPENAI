# Ultron validation report

**Date:** 2026-12-17. The report covers only checks actually run in this environment.

## PASS

- Frontend production build completes; existing large-chunk and ineffective dynamic-import warnings remain.
- Frontend test suite: **146 passed** in the latest complete frontend run (29 test files). Focused control, speech-result, and microphone tests: **15 passed**. Build/type-check passed, with existing chunk-size and dynamic-import warnings.
- Prior backend server, speech, and security run: **1,393 passed, 115 skipped**. A broader full-repository run below is more recent but did not complete.
- Python compilation, shell syntax, and `git diff --check` passed for reviewed files.
- Local `/health` and `/ultron` returned HTTP 200 during the session; a live OmniRoute reply returned HTTP 200.
- GNOME guidance overlay is stopped/disabled; private `ydotoold` service/socket were active at last host check.
- Ollama is enabled as a per-user systemd service bound to `127.0.0.1:11434`; the live status endpoint found `qwen3.5:2b` installed and ready.
- Ultron local mode returned a live streamed answer via Ollama. Direct `ollama run qwen3.5:2b` also completed; CPU was used, and Ollama did not use Iris Xe.
- After API restart, local Ultron mode returned a live greeting in about four seconds. Diagnosis: Qwen 3.5's default extended reasoning filled Ollama's response budget before user-visible text; local chat now requests `think: false` and has a regression test.
- Faster-Whisper health returned available. A generated Flite speech sample was transcribed by `/v1/speech/transcribe`; a real user utterance was not recorded.
- A one-second ALSA capture to `/dev/null` succeeded without saving audio.
- ydotool typed a test phrase into a temporary Wayland Zenity entry; captured text matched. The emergency stop script incremented the live API interrupt generation by one.
- Ydotool click handling now runs pointer movement and clicking as separate command invocations. The live mouse click test was inconclusive and is not a PASS.
- Live Open-Meteo query returned a current weather report and forecast for Chennai. No private location was used beyond the city supplied in prior context.
- Sentinel HTML, local Three.js module, and local GLB model returned HTTP 200 from the development server; production build output contains them and the generated service worker precaches them. Embedded visual render was not confirmed because the browser automation call timed out.
- Security regression tests reject an untrusted Host header, a simple cross-origin API POST, and accept an explicitly configured deployment host.
- Live API after restart returned HTTP 400 for an untrusted Host, HTTP 403 for an untrusted write Origin, and HTTP 501 for an attempt to enable the desktop overlay.
- A 40-second API liveness sample returned HTTP 200 on all 20 checks. One idle snapshot showed Ultron at about 101 MB RSS and Ollama at about 41 MB RSS; the other Node processes were not attributed. This is not a stress profile or long-duration reliability test.

## FAIL / known defects

- Sentinel assets are local and precached, but no completed browser render/offline launch has been observed. Full offline rendering remains unverified.
- The GTK overlay previously interfered with the user's cursor. The desktop overlay toggle is removed and the API fails closed; this disables desktop-wide annotation until pass-through can be demonstrated safely.

## BLOCKED / NOT TESTED

- Real microphone capture, browser-recognition latency/accuracy, local/Groq transcription on the user's voice, speaker playback, and acoustic barge-in were not tested with the user's physical hardware.
- Offline text chat is verified. End-to-end live speech through microphone → local ASR → offline reply → speaker remains unverified.
- Live mouse clicking and physical GNOME emergency shortcut activation remain unverified. Scroll, screen sharing/vision, Gmail, live web search, reminder notification delivery, and browser-extension actions were not exercised end to end. Reminder create/list/cancel/persistence passed using a temporary SQLite database.
- Provider failover and restart/provider outage matrix remain untested. CPU/RAM process figures are point-in-time observations only, not a controlled profile.

## Warnings

- pytest reports existing pytest-asyncio loop-scope and Starlette/httpx TestClient deprecation warnings.
- Frontend build reports existing large bundle and dynamic import warnings.

Do not interpret mocked route or provider tests as live provider/account/hardware tests; live service checks above are separately identified.

## Stop and interruption work (2026-12-17)

- Added a server interruption endpoint scoped to the conversation. It invalidates the active reply generation, optionally clears only that conversation's pending approval, and stops model/tool loops at safe checkpoints. Starting a fresh turn supersedes older work for that conversation.
- Added UI routing for explicit stop/cancel phrases, typed stop, Escape/emergency stop, and a typed “change direction” prefix. The UI clears active audio and screen sharing on emergency stop. The backend returns a plain stop result rather than leaving a stale ellipsis.
- Backend regression tests: **23 passed** across reply events and the HTTP interrupt route. Frontend control/speech/microphone focus tests: **15 passed**. Full frontend suite: **146 passed**; production build and TypeScript check passed.
- Live browser check: with the restored local page open, typed `stop` and sent it; the transcript showed `Stopped. You have control.` Local API health and frontend page returned HTTP 200 afterward.
- A broader full-repository Python suite was attempted; final status and counts are recorded below. The run was interrupted while stalled at 41%, so it is incomplete and not a full-suite pass.
- Not verified: live microphone barge-in, physical emergency shortcut, actual desktop-wide mouse takeover, interruption during a blocking tool invocation, or screen video/audio-token streaming. Pointer movement detection only observes movement over the Ultron browser page. Screen vision remains opt-in sampled still frames; the native overlay remains disabled because Wayland cursor pass-through is unproven.

### Broader Python suite result

- `.venv/bin/python -m pytest -q --tb=short` ran for 183 seconds and was interrupted after it stopped progressing at 41%, inside an SSL wait. At interruption it reported **4,147 passed, 23 failed, 60 skipped**; this is not a completed full-suite pass.
- Failures included the loop guard, WhatsApp channel contract, memory CLI/context, optional live connectors, Rust/Gemma live engine tests, and subprocess runner tests. These are not evidence of failure in the new interruption route; focused interruption tests passed separately. The run was interrupted while stalled, so the remaining tests were not executed.
- Rerun only the relevant full suite in an environment with optional live services and network cases configured or skipped, and investigate the listed regressions before claiming repository-wide green status.
# WhatsApp action lifecycle regression run (2026-12-17)

- `tests/server/test_ultron_whatsapp_actions.py`, `tests/server/test_ultron_reply_events.py`, `tests/channels/test_whatsapp_baileys.py`: **44 passed**.
- Covers exact intent extraction, one-time approval, “Yes”/“Confirm”/“Go ahead”/“Proceed”/“Send it”, action-scoped “don't ask again”, changed recipient, no pending approval, unavailable integration, missing/ambiguous contacts, and confirmed/failed sends.
- WhatsApp bridge tests use a controlled acknowledgment event. No real WhatsApp account was connected and no message was sent during validation.
- Live runtime check after restarting the API: `GET /v1/channels` returned `{"channels":[],"message":"Channel bridge not configured"}`; `GET /v1/channels/status` returned `not_configured`; the API replied to the exact WhatsApp request that WhatsApp is not connected. `~/.openjarvis/config.toml` and installed Baileys dependencies are absent. This is a setup blocker, not a successful live integration test.
- The Ultron UI was reloaded and a fresh typed `hello` received a reply. The earlier interrupted `hi` had remained as a stale ellipsis until reload.
- These WhatsApp counts are from the focused regression run. A broader full-repository attempt and its incomplete result are recorded above; no live WhatsApp account was available.

# Phase 2 Real-Time Desktop Vision & Computer Use validation run (2026-12-18)

## Automated Test Results (Executed in AI Studio Container)
- **Frontend Vitest (`./frontend/node_modules/.bin/vitest run --root frontend`)**: **32 test files, 166 passed, 0 failed**.
  - Includes expanded `CompanionPage.test.tsx` verifying `DesktopSessionBar` (10 states, See/Control indicators, `Allow Gemini Vision`, `Take Over`, `End Session`), `TaskExecutionPanel` (live state machine strip, 4-tier semantic targeting, quick workflows), and Phase 2 API helpers (`updateDesktopSession`, `findSemanticElement`, `runLiveTask`).
- **Server Safety & Desktop Engine (`node --import tsx --test server/safety.test.ts server/desktopEngine.test.ts`)**: **15 passed, 0 failed**.
  - Covers all 10 `DesktopSessionState` transitions, screen permission denial & `endSession()` RAM release, `VisualContextStore` SHA-256 identical-frame deduplication & staleness detection, 4-tier semantic element targeting priority & `< 0.65` clarification guard, task state machine (`PLANNING → EXECUTING → paused → CANCELLED`), all 18 Phase 2 allowlisted tools + strict argument validation, SSRF loopback enforcement, parameter-bound approvals, and prompt-injection quarantine.
- **Local Linux Agent Python HTTP Suite (`PYTHONPATH=local_agent python3 -m unittest -v local_agent/test_agent.py`)**: **9 passed, 0 failed**.
  - Covers Bearer token auth, Origin allowlist, non-allowlisted & shell-injection rejection, confined `$HOME` path traversal protection, all 18 Phase 2 allowlisted capabilities, `get_desktop_status`, `find_visible_element`, `cancel_current_action`, `scroll_screen`/`press_key`/`click_element` input validation, `stop_all()` generation increment, and secret redaction.

## Preview Limitations & Unvalidated Physical Hardware Matrix (BLOCKED / NOT TESTED in Cloud Container)
- **Physical GNOME Wayland desktop**: Not available inside the headless AI Studio container. Real `xdg-desktop-portal` screen permission prompts, `gnome-screenshot`/`grim` capture, `tesseract eng+tam` OCR on real windows, live `pyatspi` GNOME accessibility tree traversal, `ydotool` mouse/keyboard/scroll automation, `wl-copy`/`wl-paste`, `brightnessctl`, `playerctl`, and `loginctl lock-session` **remain NOT TESTED on physical hardware**.
- **Live Gemini Vision API calls**: `GEMINI_API_KEY` is not configured in this container, so live multimodal Gemini Vision responses are not exercised here (server gracefully returns structured unavailable notice and enforces the `403` user-authorization privacy gate).
- Follow `/WAYLAND_VALIDATION.md` on the physical **Intel Core i7-1185G7 / 32 GB RAM / Intel Iris Xe** Linux desktop to complete the 15-point physical validation checklist.

# Voice-to-Linux Desktop Actions Fix validation run (2026-12-18)

## Automated Test Results (199 passed, 0 failed)
- **Local Linux Agent Python Suite (`PYTHONPATH=local_agent python3 -m unittest -v local_agent/test_agent.py`)**: **14 passed, 0 failed**.
  - Verified `set_brightness_relative` (+10% `500 -> 600`, -15% `600 -> 450`), `set_brightness` (75% `-> 750`), and `get_brightness` against an isolated Linux sysfs backlight directory (`intel_backlight`/`amdgpu_bl0`).
  - Verified invalid brightness values (`0`, `105`, `-5`, relative `0`, `101`, bad direction) return HTTP `400`.
  - Verified missing backlight device returns `status: "device_missing", ok: false, verified: false`.
  - Verified permission denied returns `status: "permission_required", ok: false, verified: false` with `video` group / udev remediation guidance.
  - Verified hardware verification failure (frozen `actual_brightness`) returns `status: "verification_failed", ok: false, verified: false` instead of claiming success.
- **Server Safety, Desktop Engine & Voice Command E2E (`node --import tsx --test server/safety.test.ts server/desktopEngine.test.ts server/voiceCommandRouter.test.ts`)**: **18 passed, 0 failed**.
  - Verified all 10 desktop voice command families (brightness, lock screen, clipboard copy/paste/read, open/find documents, open applications, media playback, volume control, keyboard shortcuts, mouse clicks, scrolling).
  - Real subprocess E2E test spawned `python3 local_agent/ultron_linux_agent.py` with `ULTRON_BACKLIGHT_DIR`, paired via `POST /v1/companion/agent/connect`, sent `"Increase brightness by 10%"` to `POST /v1/companion/voice-command`, verified all 6 stages (`command_received -> command_understood -> connecting_to_desktop -> executing_action -> verifying_result -> completed`), and confirmed the sysfs `brightness` file updated from `500` to `600`.
  - Verified disconnected local agent returns `finalStage: "local_agent_disconnected"` (`executed: false, verified: false`), `"Lock screen"` returns `finalStage: "permission_required"` with a queued parameter-bound approval, and `POST /v1/companion/stop` notifies the agent and increments `interruptGeneration`.
- **Frontend Vitest (`./frontend/node_modules/.bin/vitest run --root frontend`)**: **32 test files, 167 passed, 0 failed**.
  - Verified `splitStatusFrames` parses desktop `status` frames without leaking them into spoken output (`orbStates.test.ts`), and `executeCompanionVoiceCommand` posts to `/v1/companion/voice-command` (`CompanionPage.test.tsx`).

## Physical Host Hardware Limitation (NOT TESTED in Cloud Container)
- This AI Studio container has no `/sys/class/backlight` hardware device, `brightnessctl`, `gdbus`, `playerctl`, `wpctl`/`pactl`, `xdotool`/`ydotool`, or `loginctl`.
- Consequently, **real physical screen brightness on the user's Linux laptop was NOT changed during container tests**. To execute real desktop actions on your physical Linux host, run `python3 local_agent/ultron_linux_agent.py` locally and pair its loopback URL + Bearer token in **Companion → Linux Bridge**.

# Linux Mouse & Keyboard Control Integration validation run (2026-12-18)

## Automated Test Results (208 passed, 0 failed)
- **Local Linux Agent Python Suite (`PYTHONPATH=local_agent python3 -m unittest -v local_agent/test_agent.py`)**: **20 passed, 0 failed**.
  - Added fake-`ydotool` subprocess tests verifying `move_mouse` (explicit coords and `position="center"`), `click_element` (at coords & `atCurrentPointer`), `double_click_element`, `right_click_element`, `type_text`, `press_key` (`Ctrl+L`, `Return`), `scroll_screen` (`down`, `right`), and `YDOTOOL_SOCKET` env propagation.
  - Verified invalid coordinates/args return HTTP `400`, non-zero `ydotool` exits return HTTP `422` and release stuck keys/buttons, timeouts raise `TimeoutError`, and `/v1/stop` during an active slow action returns `inputs_released: true` and cancels execution (HTTP `409`).
- **Server Safety, Desktop Engine & Voice Command E2E (`node --import tsx --test server/safety.test.ts server/desktopEngine.test.ts server/voiceCommandRouter.test.ts`)**: **21 passed, 0 failed**.
  - Added parsing coverage for mouse move, click/double-click/right-click here, typing (`"Type ULTRON REAL DESKTOP TEST."`), Enter, scroll down, and 4-step `"Open the browser and search for Python."`.
  - Added real spawned-agent E2E test executing `"Move the mouse to the center."`, `"Type ULTRON REAL DESKTOP TEST."`, `"Press Enter."`, `"Scroll down."`, and `"Click here."` through `ultron_linux_agent.py` with `ULTRON_YDOTOOL_SOCKET`, confirming unresolved `"Double-click this icon."` stops at `permission_required` without clicking.
  - Added stale-frame rejection test confirming named clicks abort (`finalStage: "failed"`, `clickDispatched: false`) when screen SHA-256 changes between capture and click.
- **Frontend Vitest (`./frontend/node_modules/.bin/vitest run --root frontend`)**: **32 test files, 167 passed, 0 failed**.

## Physical Host Validation Status (PENDING USER CONFIRMATION)
- The cloud container has no `/run/user/1000/.ydotool_socket`, `ydotool`, GNOME Wayland session, `pyatspi`, or `tesseract`.
- Physical validation on the user's **Ubuntu 26.04.1 LTS / GNOME Wayland / Dell Latitude 5520** host (opening a blank text editor, running `"Type ULTRON REAL DESKTOP TEST."`, verifying text appeared, then testing `"Move the mouse to the center."` and `"Click here."`) is **NOT marked passed** until the user confirms it via **Companion → Linux Bridge → Safe Physical Validation**.

