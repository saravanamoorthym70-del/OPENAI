---
title: PC Voice Assistant & Agent Setup
description: Official non-interactive setup path for the Ultron PC voice assistant and HUD
search:
  boost: 3
---

# PC Voice Assistant & Agent-Driven Setup

This guide describes the existing Ultron voice assistant paths. Browser HUD speech recognition, uploaded Groq Whisper clips, local Whisper, and the native desktop listener have different privacy, latency, and offline behavior. A code path is not proof that a provider/device is configured. See the repository-root `VOICE_CONFIGURATION.md`, `AI_PROVIDER_CONFIGURATION.md`, and `FEATURE_STATUS.md` for verified limits and setup details.

---

## Prerequisites

| Component | Requirement | Notes |
|---|---|---|
| OS | Windows 10/11, macOS, or Linux | Server and browser HUD run on all three; native desktop features vary by OS/session |
| Python | 3.11 – 3.13 | Python 3.14 is unsupported (`requires-python = ">=3.11,<3.14"`) |
| `uv` | Latest | Python package and virtual-environment manager |
| Node.js | 22+ | Required for the HUD frontend (and optional OmniRoute) |
| Ollama | Optional | Local inference engine; automatic voice-HUD fallback is not verified by this setup |
| Rust toolchain | Stable (optional) | Required only when adding `--group desktop-native` |

---

## 1. Clone the repository

```bash
git clone https://github.com/codeWithNitish01/OpenUltron.git
cd OpenUltron
```

---

## 2. Install Python and frontend dependencies

Install the voice assistant, desktop server, and browser extras using the committed lockfile:

```bash
uv sync --locked --extra desktop --extra voice --extra ultron-desktop --extra browser
```

If Rust (and MSVC Build Tools on Windows) is installed and you want the native Rust extension (`openjarvis_rust`):

```bash
uv sync --locked --extra desktop --extra voice --extra ultron-desktop --extra browser --group desktop-native
```

Install the HUD frontend dependencies:

```bash
cd frontend
npm ci
cd ..
```

---

## 3. Optional: configure local inference (Ollama)

Start Ollama and pull a model appropriate for your machine. Model IDs and hardware needs vary:

```bash
ollama pull qwen3.5:2b
```

Initialize the framework's local engine configuration (this does not by itself enable voice-HUD auto-fallback):

```bash
uv run ultron init --engine ollama --no-download --no-analytics --force
```

---

## 4. Configure cloud routing (optional)

The voice HUD sends chat to the `ultron-free` alias through OmniRoute. Configure the actual provider and model in OmniRoute; the alias does not guarantee a free tier or a local fallback.

1. Install OmniRoute and bind it to loopback only (`127.0.0.1:20128`):

   ```bash
   npm install -g omniroute
   OMNIROUTE_SERVER_HOST=127.0.0.1 omniroute --no-open
   ```

2. Open `http://127.0.0.1:20128`, configure the provider key in OmniRoute, and create/select a route named `ultron-free`.
3. Do not paste provider keys into Ultron chat or the frontend. Keep them in OmniRoute's provider settings; `cloud-keys.env` is only for backend integrations that explicitly read it.

   ```ini
   # No voice-HUD API keys belong in this file.
   ```

4. Provider status in the HUD reports gateway connectivity and Ollama model names, but does not validate provider quota or model completion.

---

## 5. Verify installation

Run the diagnostic check:

```bash
uv run ultron doctor
```

Start the API server on loopback and check its health endpoint:

```bash
uv run ultron serve --host 127.0.0.1 --port 8000
```

In another shell:

```bash
curl -fsS http://127.0.0.1:8000/health
```

---

## 6. Launch the voice assistant

- **Windows desktop orb + tray + HUD**:

  ```powershell
  .venv\Scripts\pythonw.exe -m ultron.ultron_desktop --open
  ```

  Or double-click `Start Ultron.cmd` in the repository root.

- **Any OS (API server + browser HUD)**:

  ```bash
  uv run ultron gui
  ```

  Then open `http://localhost:5173/ultron`.

---

## Security defaults

- **Loopback-only binding**: Ultron binds `127.0.0.1` by default and refuses non-loopback binds without `OPENJARVIS_API_KEY`.
- **Confirmation gates**: Destructive PC actions, outbound email sends, and risky browser clicks require explicit user confirmation before execution.
- **Secret redaction**: API keys, tokens, and credentials are redacted before tool output reaches a cloud model or action log.
- **Non-interactive Windows installer**: Automated environments on Windows can also invoke `deploy/windows/install.ps1 -SkipService` (or set `$env:OPENJARVIS_SKIP_SERVICE = '1'`).
