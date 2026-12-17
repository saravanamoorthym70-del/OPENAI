# Ollama setup

Ultron now supports explicit Cloud, Offline, and Automatic modes in the voice HUD Settings. The local provider uses Ollama's loopback API. The configured default is `qwen3.5:2b`.

## Install and start the local service

Install Ollama from its official Linux installer or package source, then run:

```bash
./scripts/install-ollama-user-service.sh
systemctl --user status openultron-ollama.service
curl -fsS http://127.0.0.1:11434/api/tags
```

Ultron's user service binds only to `127.0.0.1:11434`; it does not expose the unauthenticated Ollama API to the LAN. If your Ollama executable is outside `PATH`, make sure `command -v ollama` resolves before running the installer.

## Install and verify a model

The host used for this implementation already had `qwen3.5:2b` downloaded. Its official Ollama tag is [qwen3.5:2b](https://ollama.com/library/qwen3.5:2b). To install it on another machine:

```bash
ollama pull qwen3.5:2b
ollama run qwen3.5:2b "Say hello in one sentence"
```

Then open Ultron Settings → **AI provider mode** and choose **Offline · Ollama only**. **Automatic** tries cloud first and falls back to Ollama only if the cloud fails before any answer text is sent. It will not splice partial answers from different providers.

The host's live local chat was CPU-backed; Ollama reported that the Iris Xe integrated GPU was disabled for inference. This small model can answer offline but is slower and less capable than the configured Groq cloud model. Local model chat disables model-invoked tools, so it cannot claim it performed web or desktop actions. Existing deterministic quick commands still use their safety handlers.

Override the model by setting `ULTRON_OLLAMA_MODEL` for the Ultron API process. Never set it to a cloud combo name unless that exact model exists in Ollama.
