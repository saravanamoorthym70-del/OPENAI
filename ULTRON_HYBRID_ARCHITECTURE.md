# Ultron Hybrid Desktop Companion Architecture

Ultron Ultimate combines the existing Ultron web interface with a Skydive-style real-time, voice-first, accessibility-first desktop companion built around a strict hybrid boundary:

1. **Google AI Studio Web Application** (`/frontend/src/pages/CompanionPage.tsx` + `/server/companionRouter.ts` + `/server/gemini.ts`)
   - Server-side Gemini intelligence via `@google/genai` Interactions API (`gemini-4-hydrogen` for streaming text/vision/structured task plans, `gemini-3.5-transcribe` for audio transcription, `gemini-3.8-flash-lite-tts` for neural voice synthesis).
   - Automatic honest fallback to **Offline Ollama** (`OLLAMA_BASE_URL` / `OLLAMA_MODEL`) or explicit unconfigured notice when neither `GEMINI_API_KEY` nor Ollama is reachable.
   - Browser-Only Mode with user-authorized `getDisplayMedia` screen preview, non-obstructive visual assistance overlay, Smart Screen Reader, Accessibility-First controls (WCAG AAA High Contrast, Font Scaling, Large Controls, Reduced Motion, Switch Access), and English / Tamil (`தமிழ்`) / Tanglish support.
2. **Standalone Local Linux Desktop Agent** (`/local_agent/ultron_linux_agent.py`)
   - Runs on the host Linux desktop (`127.0.0.1:47821` loopback only).
   - Authenticated with a random 256-bit Bearer pairing token checked in constant time (`hmac.compare_digest`) plus strict Origin allowlist.
   - Executes only allowlisted desktop operations (`shell=False`): GNOME/Wayland capture (`gnome-screenshot`/`grim`/`spectacle`), Tesseract OCR (`eng+tam`), AT-SPI (`pyatspi`) accessibility tree inspection, clipboard (`wl-copy`/`wl-paste`/`xclip`), brightness (`brightnessctl`), media (`playerctl`/`wpctl`/`pactl`), input (`ydotool`/`xdotool`), recent documents/open (`xdg-open`, confined to `$HOME`), lock screen (`loginctl`), and trash deletion (`gio trash`, confined to `$HOME`).

## Honest Capability Matrix

| Capability | Browser-Only Mode (AI Studio Preview) | Hybrid Mode (With Local Linux Agent) | Offline Ollama Mode |
| --- | --- | --- | --- |
| Natural Chat & Reasoning | Gemini 4 Hydrogen (requires `GEMINI_API_KEY` on server) | Gemini 4 Hydrogen or Offline Ollama | Local Ollama (`OLLAMA_BASE_URL`) |
| Voice Input (EN / TA / Tanglish) | Browser Web Speech API (Chrome/Edge) + text fallback | Browser Web Speech + Gemini 3.5 Transcribe | Browser Web Speech API |
| Voice Output & Smart Screen Reader | Gemini 3.8 Flash-Lite TTS + Browser SpeechSynthesis | Same + AT-SPI/OCR ingestion | Browser SpeechSynthesis |
| Live Screen Awareness | Browser `getDisplayMedia` preview + Gemini Vision | GNOME/Wayland capture + Tesseract OCR + AT-SPI | OCR text reasoning via Ollama |
| Host Desktop Control (Mouse, Keyboard, Apps, Files, Media, Brightness, Lock) | **Blocked honestly** (`requires_local_agent`) — never faked | Allowlisted execution with risk-tiered confirmations & post-action verification | Requires local Linux agent |
| Priority Stop (`Esc`, `Ctrl+Shift+X`, STOP button, voice "Stop"/"நிறுத்து"/"niruthu") | Immediately aborts streams, audio, reader & pending approvals | Same + sends `/v1/stop` to terminate host agent subprocesses | Works fully offline |

## Security Safeguards

- **Server-only API keys**: `GEMINI_API_KEY` is read strictly in Node.js (`process.env.GEMINI_API_KEY`) and never exposed to the browser or any UI form.
- **SSRF protection**: `/v1/companion/agent/connect` enforces loopback-only hostnames (`127.0.0.1`, `localhost`, `[::1]`).
- **Allowlisted tools & parameter-bound approvals**: Medium/high-risk actions generate a single-use approval bound to a SHA-256 hash of `{ tool, canonicalArgs, riskLevel }` and `interruptGeneration`.
- **Untrusted screen data quarantine**: Screen OCR, clipboard, and accessibility text are wrapped in `<untrusted_data>` delimiters to block prompt injection.
- **Ephemeral media & secret redaction**: Screen frames are kept in memory only (local agent unlinks temp PNGs immediately); API keys, Bearer tokens, and passwords are redacted from logs and activity history.

## Verification Separation: Automated vs Real Linux Desktop

### Automated & Preview Verified (Inside AI Studio Container)
- Frontend unit & component tests: `./frontend/node_modules/.bin/vitest run --root frontend`
- Server safety & approval unit tests: `node --import tsx --test server/safety.test.ts`
- Local Linux agent HTTP/security unit tests: `python3 -m unittest local_agent/test_agent.py`
- TypeScript build, Vite bundle, ESLint, dependency audit, and live HTTP curl checks against `http://127.0.0.1:3000`.

### Must Be Validated on Real Linux Desktop Hardware (Not Possible Inside Browser Sandbox)
1. Start `python3 local_agent/ultron_linux_agent.py` on an Ubuntu/Fedora GNOME Wayland or X11 machine and pair in **Companion → Linux Bridge**.
2. Verify GNOME desktop portal screen-capture permission dialog, ephemeral capture, and `tesseract` English + Tamil (`eng+tam`) OCR output.
3. Enable `gsettings set org.gnome.desktop.interface toolkit-accessibility true` and validate `inspect_accessibility` with `python3-pyatspi`.
4. Test `ydotool` (Wayland) / `xdotool` (X11) pointer clicks, typing, `brightnessctl`, `playerctl`, `wl-copy`/`wl-paste`, and `loginctl lock-session` confirmation flow.
5. Set `GEMINI_API_KEY` in the server environment (or run local `ollama serve`) and validate live Gemini 4 Hydrogen streaming, vision control highlighting, and Gemini 3.8 Flash-Lite TTS playback with real microphone audio in English, Tamil, and Tanglish.
