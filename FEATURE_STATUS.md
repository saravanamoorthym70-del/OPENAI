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
