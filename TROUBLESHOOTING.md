# Ultron troubleshooting

## Check the local services

```bash
curl -i http://127.0.0.1:8000/health
curl -i http://127.0.0.1:20128/api/health
curl -i http://127.0.0.1:5173/ultron
```

The System panel displays OmniRoute and Ollama reachability. OmniRoute's health endpoint does not prove that a configured provider model or key works; a completion test is needed.

## No voice transcript

1. Confirm microphone permission for the current browser origin.
2. Select Browser, Groq Whisper, or local Whisper in Settings. Browser recognition may require network; Groq/local Whisper need their own route/runtime.
3. Confirm the listening indicator changes and the live transcript shows words.
4. For local Whisper, install the configured speech extra/model and check the server logs.

## Repeated transcript

Reload the page after updating. Current code consumes cumulative browser result indices exactly once. A physical microphone/browser test is still required for device-specific replay, echo, and noise issues. Use headphones to reduce speaker echo.

## Voice reply fails

Check `/v1/ultron/provider-status`, OmniRoute's provider connection and model alias `ultron-free`, internet/quota, then the Ultron server log. Do not change the model to `qwen3.5:2b` unless that model exists in the actual selected engine.

## Wayland click/type fails

```bash
systemctl status openultron-ydotoold.service --no-pager
ls -l "/run/openultron-ydotoold/$(id -u).sock"
```

Restart Ultron after installing the service so `YDOTOOL_SOCKET` reaches the API process. The overlay remains disabled for cursor safety.

## Emergency stop

Press `Ctrl+Alt+Shift+Esc` to stop the voice task and release the microphone/screen stream. The shortcut only works while the per-user GNOME binding is registered and the Ultron page is open to receive the generation change.
