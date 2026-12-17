# Open Ultron project audit

**Audit date:** 2026-12-16  
**Host:** Ubuntu with GNOME on Wayland; Intel Core i7-1185G7, 32 GB RAM, Intel Iris Xe  
**Repository:** existing OpenUltron checkout; the project name is Ultron (not SaraAI).

## Scope and evidence

This audit combines source inspection, existing project documentation, the current modified checkout, service state, and checks run in this session. “Present in source” is not treated as proof that a feature works. Each statement is marked with its evidence and remaining validation needs. Hardware behavior, connected accounts, and remote provider behavior cannot be certified by source inspection alone.

## Architecture

- **Python backend:** `src/ultron/` is the OpenJarvis-based framework. FastAPI is assembled in `src/ultron/server/app.py`; the Ultron voice and tool routes are added by `src/ultron/server/ultron_brain.py`. Model engines, speech backends, memory stores, tools, schedulers, channels, and connectors are separately registered modules.
- **Ultron voice HUD:** React/TypeScript/Vite under `frontend/`, with the voice experience in `frontend/src/pages/UltronPage.tsx` and API helpers in `frontend/src/lib/api.ts`.
- **Cloud routing:** Ultron's voice brain calls a local OmniRoute OpenAI-compatible endpoint (`127.0.0.1:20128`) using `ultron-free`. The actual provider/key/model selection lives in OmniRoute. A live reply request returned HTTP 200 in this session.
- **Local inference:** the framework includes Ollama and other engines. The user's Ultron voice HUD has been changed to use OmniRoute/Groq and does not itself verify an offline local fallback. The host's `~/.openjarvis/config.toml` references `qwen3.5:2b`, which OmniRoute previously reported as unavailable; this configuration is a known mismatch requiring reconciliation.
- **Speech:** browser `SpeechRecognition` is the HUD default and may use the browser vendor's remote service. Alternative paths upload a completed utterance to Groq Whisper or the local `/v1/speech/transcribe` endpoint; a separate native desktop listener uses Faster-Whisper. TTS choices include browser, local Ultron/Kokoro, and other framework backends.
- **Desktop control:** Windows-specific `pc_control.py` has Linux desktop-app launching paths. `linux_desktop_control.py` provides X11 `xdotool` / Wayland `ydotool` tools. The host's private `ydotoold` system service is active with a mode-0600 socket owned by the user; the Ultron API must be launched with `YDOTOOL_SOCKET` set to that socket. The startup script does this.
- **Browser control:** `browser_control.py` owns the existing app-browser control tools; new browser bridge/extension code exists in this dirty checkout but needs a security and installation audit before being called reliable.
- **Screen guidance:** the HUD has user-initiated screen capture and optional periodic frame analysis. A GTK/XWayland overlay implementation exists, but it was disabled after it interfered with the user's cursor. Keep it disabled until non-interference is proven.
- **Persistence/integrations:** the framework has SQLite-backed memory, reminder/digest scheduling, weather and search tools, Gmail/Google connectors, and browser tools. Per-feature account configuration and real-world behavior depend on credentials and external services.
- **Security:** the active development server is bound to loopback. Ultron's `/v1` routes use the app authentication middleware when an API key is configured; local defaults may have auth disabled. Tool-level approval/redaction code exists. New routes and desktop/browser bridge code need dedicated review/tests.

## Host observations

- API health returned HTTP 200; the voice reply stream returned a real response over the configured OmniRoute route.
- Vite served `/ultron` with HTTP 200. The main HUD build succeeds. The Sentinel static page currently imports Three.js from jsDelivr, so it has not been independently checked and will not work without internet.
- The per-user GTK guidance overlay was disabled at the user's request after cursor interference. It must remain off by default. No screen overlay is currently running.
- `/dev/uinput` was not directly accessible to this unprivileged session. The user installed a root-owned ydotool daemon with a private user-owned socket; the service was active at the last check.
- No physical microphone test or live app click/type test was performed. Browser automation surfaces were not available to this chat for UI inspection.
- The repository already had substantial user changes before this audit. They are preserved; this audit does not claim those changes were authored in this phase.

## Audit findings and immediate risks

1. The README and setup guide promise offline wake-word/ASR and automatic Ollama fallback more broadly than the current browser HUD path has verified. Documentation needs to distinguish the browser HUD, native desktop listener, local inference, and cloud routes.
2. Web Speech API results are cumulative. The HUD's previous code appended final results and could submit repeated text. This was fixed immediately before the audit; build succeeds, but deterministic recognition tests and physical microphone validation remain necessary.
3. The browser voice path starts the model response only after its pause timer; Groq Whisper sends completed audio clips. Groq does not make this continuous audio-token streaming. Do not label either path as direct audio streaming.
4. The overlay has caused input interference. Its service is disabled and the current UI should not auto-enable it. Redesign and verify click-through behavior before re-enabling.
5. GNOME Wayland input requires `ydotoold` and `/dev/uinput` access. The private system service/socket is set up, but end-to-end tool calls have not yet been validated; never expand access to the whole `input` group as a shortcut.
6. Existing endpoint auth depends on launch configuration. Review all new and existing API entry points, including browser bridge routes, local-only assumptions, CORS/CSRF, and token handling.
7. Several integrations require external credentials and cannot be marked working until an authorized end-to-end check is available.
8. Sentinel's Three.js import map points at jsDelivr. Bundle the existing Three.js dependency locally if Sentinel must work offline, then verify it separately without weakening the main HUD.

## Initial audit status

See [FEATURE_STATUS.md](FEATURE_STATUS.md) for feature-level classifications and [IMPROVEMENT_ROADMAP.md](IMPROVEMENT_ROADMAP.md) for the phase-by-phase completion plan. Those documents are updated as work and validation proceed.
