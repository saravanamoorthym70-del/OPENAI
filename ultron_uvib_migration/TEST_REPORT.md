# ULTRON UVIB Verification & Test Report

## Cloud Container Verified Checks
- **TypeScript / Applet Build (`npm run build` / `tsc`)**: Passed (`tsc --noEmit -p frontend/tsconfig.json`, `tsc -b && vite build`).
- **Backend Automated Test Suite (`npx tsx --test server/*.test.ts`)**: 144/144 passed (`0` failures, `0` skipped), including `server/uvib.test.ts`:
  - English, Tamil, and Tanglish ordinary conversations stay on conversational path (`routing_target: "conversation"`, `task_id: null`).
  - Multi-step natural-language requests via `/v1/companion/chat/stream`, `/v1/companion/voice-command`, and `/v1/voice/turn` hand off to UAE with Level 2 approval pause and verified completion.
  - Multilingual EN/Tamil/Tanglish reliability commands (`check health`, `why did the previous task fail`, `recover`, `undo`, `நடக்கிற வேலையை நிறுத்து`) route accurately and enforce Level 2/Level 3 approval boundaries.
  - Voice interruptions (`stop_speech`, `stop_task`, `stop_all`), rapid duplicate transcript suppression, and 60s interrupted-mutation replay suppression operate deterministically.
  - HTTP `401` authentication and strict per-user context isolation (`404` on cross-user `conversationId`) enforced.
  - Provider health states strictly distinguish `configured`, `authenticated`, `degraded`, `unavailable`, and `not_configured` (optional Ollama/OmniRoute).
- **Frontend Automated Test Suite (`npm --prefix frontend test`)**: 38/38 test files (181/181 tests) passed, including `frontend/src/lib/uvibApi.test.ts` and `frontend/src/pages/CompanionPage.test.tsx`.

## Pending Physical Ubuntu Host Validation
- Live browser microphone / Web Speech API & physical speaker TTS playback on Ubuntu 26.04.1 LTS GNOME Wayland.
- Live Wayland desktop input via `local_agent/ultron_linux_agent.py` + `ydotoold`.
- Live authenticated cloud AI API calls (Gemini / NVIDIA NIM) with host `.env` credentials.
