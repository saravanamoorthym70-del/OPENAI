# Dependencies & Environment Variables (Names Only — Zero Secrets)

## 1. Python Runtime
- **`local_agent/ultron_linux_agent.py`**: Python 3.10+ standard library only (zero third-party pip packages required).
- Optional OS/Python packages for OCR & AT-SPI:
  - `sudo apt install ydotool tesseract-ocr tesseract-ocr-tam python3-pyatspi python3-pil wl-clipboard playerctl brightnessctl gnome-screenshot xdg-utils`
- Existing Python backend (`src/ultron/`): keep your existing `pyproject.toml` and `uv` environment unchanged.

## 2. Node.js Runtime (Hybrid Web/API Bridge)
- Root `package.json`: `@google/genai ^3.11.1`, `express ^5.1.0`, `tsx ^4.19.3`, `@types/express ^5.0.1`, `@types/node ^22.14.0`
- Root `"start"` script: `tsx server.ts` (matches `Dockerfile` production command)
- Frontend `frontend/package.json`: React `^19.3.1`, Vite `^8.3.6`, Vitest `^5.1.0`, Tailwind CSS `^4.3.3`, Tauri 2 (`frontend/src-tauri/`)

## 3. Environment Variables (See `.env.example`)

| Variable | Side | Default | Purpose |
| --- | --- | --- | --- |
| `GEMINI_API_KEY` | Server | *(unset)* | Server-side Gemini API key (chat, vision, code analysis, Google Search grounding). NEVER expose in frontend. |
| `OLLAMA_BASE_URL` | Server | `http://127.0.0.1:11434` | Optional local Ollama endpoint for offline chat. |
| `OLLAMA_MODEL` | Server | `qwen3.5:2b` | Preferred local Ollama model name. |
| `ULTRON_REQUIRE_AUTH` | Server | `0` (`1` in Docker/Cloud Run) | Enforce `Authorization: Bearer` sessions on `/v1/*` and `/api/*`. |
| `ULTRON_ALLOW_REGISTRATION` | Server | `0` | Allow self-registration after initial admin setup. |
| `ULTRON_ADMIN_PASSCODE` | Server | *(unset)* | Optional bootstrap passcode required for first-run `/v1/auth/setup`. |
| `ULTRON_SESSION_SECRET` | Server | *(random 32 bytes at boot)* | Optional HMAC secret for user ID derivation. |
| `ULTRON_MEMORY_PATH` | Server | `~/.config/ultron/memory-store.json` | Owner-only (`0600`) persistent user-isolated memory store. |
| `ULTRON_USERS_PATH` | Server | `~/.config/ultron/users.json` | Owner-only (`0600`) scrypt-hashed user store. |
| `ULTRON_AUDIT_PATH` | Server | `~/.config/ultron/audit.jsonl` | Owner-only (`0600`) secret-redacted append-only audit log. |
| `ULTRON_AGENT_HOST` | Agent / Launcher | `127.0.0.1` | Loopback-only bind host. |
| `ULTRON_AGENT_PORT` | Agent / Launcher | `47821` | Local Linux desktop agent HTTP port. |
| `ULTRON_AGENT_URL` | Server | *(unset)* | Optional explicit loopback agent URL. |
| `ULTRON_AGENT_TOKEN` | Agent / Server | *(auto-generated `0600`)* | Optional pre-shared Bearer token (min 16 chars). |
| `ULTRON_AGENT_CONFIG_PATH` | Agent / Server | `~/.config/ultron/agent-pairing.json` | Owner-only (`0600`) persistent pairing config. |
| `ULTRON_YDOTOOL_SOCKET` | Agent / Launcher | `/run/openultron-ydotoold/<uid>.sock` | Explicit override for private `ydotool` Unix socket. |
| `YDOTOOL_SOCKET` | Launcher | `/run/openultron-ydotoold/<uid>.sock` | Exported for `ydotool` client commands. |
| `ULTRON_ALLOWED_ORIGINS` | Agent | *(empty)* | Extra CORS origins beyond loopback / preview. |
| `ULTRON_BACKLIGHT_DIR` | Agent (tests) | `/sys/class/backlight` | Backlight sysfs path override for simulated tests. |
| `ULTRON_EPHEMERAL_TOKEN` | Tests | `0` | Prevents tests from writing `agent-pairing.json`. |
| `ULTRON_DISABLE_PERSISTED_PAIRING` | Tests | `0` | Prevents tests from reading/writing `agent-pairing.json`. |
| `ULTRON_EPHEMERAL_MEMORY` | Tests | `0` | Keeps test memory store in RAM only. |
| `ULTRON_EPHEMERAL_AUTH` | Tests | `0` | Keeps test user store in RAM only. |
| `ULTRON_EPHEMERAL_AUDIT` | Tests | `0` | Keeps test audit log in RAM only. |
