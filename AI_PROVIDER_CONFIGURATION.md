# AI provider configuration

## Voice HUD route

The voice brain calls the local OmniRoute OpenAI-compatible gateway using model alias `ultron-free`. Provider keys belong in OmniRoute's provider settings or backend credential storage. Never place them in the browser, URL, chat transcript, or source files.

The HUD's System panel queries `/v1/ultron/provider-status` for OmniRoute gateway health and Ollama reachability, model tags, configured model, and exact-tag readiness. This is a connectivity check only: gateway health does not confirm a provider key, route, quota, or a specific model completion.

## Modes and limits

- **Cloud:** selected through OmniRoute; requires internet and a configured provider route.
- **Local:** streams directly from the configured Ollama model. No model-invoked tools are sent or executed in this mode.
- **Automatic:** tries cloud first and falls back to Ollama only if the cloud fails before returning visible text. A partial cloud answer is never combined with a local answer.

The cloud alias is `ultron-free`; the local default is `qwen3.5:2b`. These names belong to different engines. Ollama currently has `qwen3.5:2b` installed on the development host, but OmniRoute cannot serve that local tag. `ULTRON_OLLAMA_MODEL` changes the local model only. The API status route never returns key values.

## API key handling

Set credentials in OmniRoute's provider settings or an approved backend-only secret store. Keep OmniRoute/API listeners on loopback. See [SECURITY.md](SECURITY.md).
