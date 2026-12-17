# Ultron validation report

**Date:** 2026-12-17. The report covers only checks actually run in this environment.

## PASS

- Frontend production build completes; existing large-chunk and ineffective dynamic-import warnings remain.
- Frontend test suite: **138 passed** (includes speech result, microphone selection and error handling tests).
- Backend server, speech, and security suites: **1,393 passed, 115 skipped**. This includes bridge authentication, provider status, Linux input policy, reminder CRUD/persistence, reply streaming, HTTP Host/origin protections, keyless WebSocket origin rejection, and API auth middleware. External services and hardware are mocked or not exercised where noted.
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
# WhatsApp action lifecycle regression run (2026-12-17)

- `tests/server/test_ultron_whatsapp_actions.py`, `tests/server/test_ultron_reply_events.py`, `tests/channels/test_whatsapp_baileys.py`: **44 passed**.
- Covers exact intent extraction, one-time approval, “Yes”/“Confirm”/“Go ahead”/“Proceed”/“Send it”, action-scoped “don't ask again”, changed recipient, no pending approval, unavailable integration, missing/ambiguous contacts, and confirmed/failed sends.
- WhatsApp bridge tests use a controlled acknowledgment event. No real WhatsApp account was connected and no message was sent during validation.
- Live runtime check after restarting the API: `GET /v1/channels` returned `{"channels":[],"message":"Channel bridge not configured"}`; `GET /v1/channels/status` returned `not_configured`; the API replied to the exact WhatsApp request that WhatsApp is not connected. `~/.openjarvis/config.toml` and installed Baileys dependencies are absent. This is a setup blocker, not a successful live integration test.
- The Ultron UI was reloaded and a fresh typed `hello` received a reply. The earlier interrupted `hi` had remained as a stale ellipsis until reload.
- Existing full-suite counts below are unchanged; the full suite was not rerun for this change.

