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

