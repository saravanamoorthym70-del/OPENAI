# Ultron improvement roadmap

This roadmap translates the supplied 13-phase prompt to the existing OpenUltron codebase. The project is named **Ultron**. Preserve the existing OpenJarvis architecture and earlier user changes. Update status as work is completed; do not mark unverified hardware or account behavior as passed.

## Stage 1 — Audit

- [x] Inspect repository layout, frontend/backend architecture, setup docs, speech engines, core routes, tools, tests, host services, and live health.
- [x] Create [PROJECT_AUDIT.md](PROJECT_AUDIT.md), [FEATURE_STATUS.md](FEATURE_STATUS.md), and this roadmap.
- [x] Record the prior overlay cursor interference; leave overlay disabled.
- [x] Review auth/CSRF/CORS/Host checks and the new browser bridge; move pairing secret from URL into authenticated WebSocket subprotocol and add regression tests.
- [x] Reconcile key README/setup-guide claims against actual cloud, local, voice, and screen behavior.
- [ ] Finish route-by-route security review for every API and connector.

## Stage 2 — Critical existing bugs

- [x] Deduplicate cumulative browser speech-recognition result indices.
- [x] Add tests for interim/final/cumulative results and short-window recognizer replay protection.
- [x] Reduce only the legacy default speech pause from 1.6 s to 0.9 s.
- [x] Keep the GNOME overlay service disabled after correcting its GTK3/Cairo startup faults.
- [x] Propagate stop/cancel from the HUD to the backend, invalidate an active turn, stop between tool rounds, and let a new user turn supersede the previous turn. Verify typed stop once in the live page; voice/hotkey/tool-in-progress cases remain pending.
- [ ] Test/listen to API errors, duplicate model submits, and stream cancellation under simulated recognizer events; cancellation is covered by focused tests, but the complete recognizer/error matrix remains pending.
- [x] Bundle Sentinel's Three.js dependencies and GLB locally, precache them for PWA offline use, and verify local HTTP delivery. Embedded visual/offline launch remains unverified.
- [ ] Verify private `ydotool` socket use through a harmless end-to-end action.

## Stage 3 — Voice recognition and TTS

- [x] Add deterministic tests for final/interim transcript updates, repeated result indices, and recognizer restart replay.
- [ ] Add empty/noisy audio and provider failure tests.
- [x] Add exact utterance deduplication across recognizer restarts with a short expiry.
- [x] Add microphone device selection and permission/error diagnostics in the HUD.
- [x] Add the local speech backend health status to the HUD and verify local transcription on generated speech.
- [x] Add audio playback timeout, cancellation resolution, and fallback to browser TTS after local audio decode/playback failure.
- [ ] Add abortable recording/transcription and make all mic/audio resources stop on route exit and error.
- [ ] Improve language/device selection and keep browser-cloud, Groq clip upload, and local Whisper privacy/latency trade-offs explicit.
- [ ] Measure time to transcript, first model token, and first spoken audio where the host permits.
- [ ] Keep claims accurate: Groq Whisper path is clip-based; only use streaming where the actual selected API supports it.
- [ ] Test physical microphone and speaker paths on the user's computer when available.

## Stage 4 — Hybrid cloud/local model routing

- [x] Add a server-side provider status/health route that never exposes credentials.
- [ ] Inspect OmniRoute's configured combo/model and report the selected backend/model in Ultron.
- [x] Add explicit cloud/local/automatic mode in UI and server configuration.
- [x] Add Ollama reachability and model discovery to the status panel.
- [x] Show OmniRoute gateway and Ollama availability in the HUD System panel.
- [x] Add configured local model readiness and text streaming with model-invoked tools disabled in local mode.
- [x] Implement request-context-preserving local fallback before any cloud text is emitted; never splice replies.
- [x] Align the configured Ollama model with the installed `qwen3.5:2b` tag; do not send that tag to OmniRoute.
- [ ] Test online, offline, missing key/model, timeout, and recovery scenarios with mocks plus live services where available.

## Stage 5 — Linux desktop automation and Wayland

- [x] Add Linux app launcher support and xdotool/ydotool tools in the existing control modules.
- [x] Install a private mode-0600 `ydotool` socket service on this host; startup script sets its socket path.
- [x] Fix ydotool click calls to issue pointer movement and click as separate commands.
- [x] Verify keyboard typing into a temporary Wayland dialog and verify the emergency-stop signal increments the live Ultron interrupt generation.
- [x] Add a repo-local Linux startup script, health check, and desktop icon installer.
- [ ] Add daemon/device permission health checks and reconnect behavior.
- [ ] Test launch, mouse click, scroll, and the registered physical emergency shortcut on Wayland using harmless targets; click test remains inconclusive. Typed stop cancels the server generation and is verified in the browser; physical hotkey still needs validation.
- [ ] Audit all task categories, confirmation previews, pending action expiration, and execution logs.
- [ ] Implement or explicitly document unsupported window management and clipboard tasks.
- [ ] Run multi-step input only after user-selected screen analysis and with action safeguards.

## Stage 6 — Screen understanding and overlay

- [x] Keep browser screen sharing explicit and frame analysis separately opt-in.
- [x] Keep the non-working overlay service disabled.
- [x] Remove the risky desktop overlay toggle and fail closed in its API while keeping guidance inside the Ultron window.
- [ ] Audit frame handling, limits, retention, and provider transport.
- [ ] Add local OCR/active-window capture only when permissions/API support can be done safely.
- [x] Fail closed for the native desktop overlay, remove its UI toggle and installer path, and keep visual guidance inside the Ultron HUD so the desktop cursor remains available.
- [ ] Re-enable any desktop-wide overlay only after a Wayland-safe implementation passes real pointer/keyboard non-interference checks.
- [ ] Keep sampled screenshots clearly distinguished from real video streaming.

## Stage 7 — Integrations and memory

- [ ] Audit tool schemas, failure handling, data boundaries, and confirmation gates for search, weather, reminders, Gmail, and browser automation.
- [ ] Verify reminder create/list/edit/delete/persistence/notification paths.
- [ ] Verify Gmail read/draft/send only with permitted credentials and explicit send confirmation.
- [ ] Audit browser extension installation, permissions, origin checks, bridge tokens, and message validation.
- [ ] Map short-term context, long-term memory, project memory, and task context to existing stores.
- [ ] Add/verify inspect, edit, delete, and disable controls for memory without removing existing stores.

## Stage 8 — Performance, reliability, privacy, security

- [ ] Perform route-by-route authentication, localhost binding, CORS/CSRF/DNS rebinding, input validation, and rate-limit review.
- [x] Add a global trusted-host check and reject foreign-origin API mutations; test hostile Host, simple cross-origin POST, and configured custom host.
- [x] Reject untrusted Origins on the keyless chat WebSocket and test the cross-site handshake path.
- [ ] Audit logs, action logs, browser tokens, credentials, screen frames, microphone bytes, and persisted conversations for exposure/retention.
- [ ] Add request timeouts, cancellation, bounded retries, connection reuse, and observable health where missing.
- [ ] Profile CPU, memory, main-thread responsiveness, network traffic, and response latency.
- [ ] Test service restart, model/provider outage, malformed inputs, and emergency stop.

## Stage 9 — UI

- [ ] Show current brain provider/model, voice recognition backend, mic permission/device, online/local mode, desktop automation state, and meaningful error states.
- [ ] Keep screen sharing, frame upload, overlay, and audio cloud routing as distinct opt-ins.
- [ ] Add mic and speaker diagnostics, latency indicators, and provider selection that reflects backend capabilities.
- [x] Repair Sentinel's unresolved `three` imports and add all local Sentinel assets to the production/offline build; HUD build passes.

## Stage 10 — Testing

- [ ] Add automated tests for the user prompt's voice, provider, desktop, screen, integration, and security matrix.
- [ ] Run focused project tests after each stage and appropriate broader suites before calling the project stable.
- [ ] Keep mocks separate from real service results; report each check as PASS/FAIL/BLOCKED/NOT TESTED.

## Stage 11 — Documentation and delivery

- [x] Update `README.md` and the voice/Linux setup docs to correct platform, model, privacy, and streaming claims.
- [x] Add/update `INSTALLATION.md`, `LINUX_SETUP.md`, `WAYLAND_SETUP.md`, `VOICE_CONFIGURATION.md`, `AI_PROVIDER_CONFIGURATION.md`, `OLLAMA_SETUP.md`, `SECURITY.md`, `TROUBLESHOOTING.md`, `TEST_REPORT.md`, `FEATURE_STATUS.md`, and `CHANGELOG.md`.
- [x] Keep confirmation state attached to pending actions; add WhatsApp contact resolution and acknowledgment-based send reporting. Real WhatsApp account validation remains pending.
- [ ] Configure a WhatsApp channel for the local Ultron runtime, install/validate its Baileys bridge, and pair the account with the user present. Current live server reports `not_configured`; no live message has been sent.
- [ ] Keep platform-specific commands accurate and identify commands requiring administrator access.
- [x] Add a safe startup and health-check path; install the desktop icon file and make its launcher find `uv` in desktop sessions with a short `PATH`.
- [ ] Publish a final status table that separates implemented, verified, blocked, and untested features.

## Completion policy

The project is complete only when every prompt item is implemented or explicitly identified as blocked by provider, platform, credential, or hardware limits; relevant automated tests pass; and real-world checks are marked honestly. Screen video streaming and audio-token streaming cannot be fabricated when a provider does not offer those interfaces.
