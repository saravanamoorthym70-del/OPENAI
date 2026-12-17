# Install Open Ultron

Ultron is this project's name. Choose the browser HUD for Linux/macOS/Windows, or the native desktop listener where supported. The HUD needs a Python environment, Node.js 22+, and a configured model route for AI replies.

## From a checkout

```bash
git clone https://github.com/codeWithNitish01/OpenUltron.git
cd OpenUltron
uv sync --locked --extra desktop --extra voice --extra ultron-desktop --extra browser
cd frontend && npm ci && cd ..
uv run ultron doctor
```

For Python tests, install the declared development extra with `uv sync --locked --extra dev`.

## Start the browser HUD

```bash
uv run ultron gui
```

Open `http://127.0.0.1:5173/ultron`. The Linux convenience launcher and desktop icon are documented in [LINUX_SETUP.md](LINUX_SETUP.md).

## Configure an AI route

The Ultron voice HUD in this checkout sends chat to the `ultron-free` model name through local OmniRoute. Configure the provider and combo in OmniRoute; do not paste API keys into the Ultron chat. See [AI_PROVIDER_CONFIGURATION.md](AI_PROVIDER_CONFIGURATION.md).

## Important scope

Cloud routing and browser speech can require the internet. Groq Whisper transcribes an uploaded utterance after a pause. Local Ollama and Faster-Whisper are separate components; install/configure and verify them before relying on offline operation. See [VOICE_CONFIGURATION.md](VOICE_CONFIGURATION.md) and [OLLAMA_SETUP.md](OLLAMA_SETUP.md).
