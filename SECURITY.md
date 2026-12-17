# Ultron security notes

## Network and API

- Keep Ultron and OmniRoute bound to `127.0.0.1` for local desktop use.
- If exposing the API beyond loopback, configure `OPENJARVIS_API_KEY`, exact CORS origins, and a trusted deployment boundary; this local assistant is not a public multi-user service.
- When configured, API middleware protects `/v1`, `/api`, metrics, and API docs with a bearer key. WebSocket routes need their own handshake checks.
- The application rejects untrusted `Host` headers globally (including WebSocket handshakes) and rejects non-allowlisted `Origin` headers on state-changing API requests. Regression tests cover rebinding hosts, simple cross-origin POSTs, and explicit deployment hostnames.
- The keyless chat WebSocket also checks browser origins; the separate browser-tab bridge permits extension origins only with its paired token.
- A non-loopback deployment must set `OPENJARVIS_API_KEY`, exact `OPENJARVIS_CORS_ORIGINS`, and `OPENJARVIS_ALLOWED_HOSTS` to its public hostnames. Do not use wildcard origins. Localhost clients remain allowed by default.

## Secrets and browser extension

- Keep model keys on the server/provider manager. Ultron redacts common credentials from tool output and action logs, but redaction is pattern-based and is not a substitute for withholding secrets.
- The tab extension stores a per-user pairing token in a mode-0600 file and an owner-only build directory. The token is passed through the WebSocket subprotocol, not the URL. The bridge verifies extension origin, loopback host, and token.
- Treat the generated extension package as a secret-bearing artifact; do not upload or share it.

## Microphone and screen

- Browser microphone and display capture require browser permission. Screen frame analysis is a separate opt-in and sends sampled image frames to the selected vision provider.
- The screen guidance overlay is disabled after cursor interference. Do not enable it by default.
- Browser SpeechRecognition may transmit audio to the browser vendor. Groq Whisper uploads completed utterances.

## Desktop actions

- Linux Wayland `ydotoold` has broad synthetic input ability at the OS level. The supplied service uses a private user-owned socket instead of adding the user to the `input` group.
- Review targets before click/type actions. Require confirmation for sends, deletion, purchases, permission changes, and shutdown. Never have the model type credentials.
- Use `Ctrl+Alt+Shift+Esc` for the GNOME emergency stop.

## Known review work

The shared host/origin boundary and new tab bridge have regression tests. Route-by-route input validation, per-endpoint rate limits, browser-extension threat modeling, and account-backed integration tests still require review. Static review and tests are not a security certification.
