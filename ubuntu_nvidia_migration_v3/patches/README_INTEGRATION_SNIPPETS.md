# Integration Guide: Automated (`integrate-nvidia-provider.mjs`) & Manual Fallback Snippets

## Automated Integration (Recommended in v2)

In v2, `install-nvidia-migration.sh --apply-integration` (or running `node ./integrate-nvidia-provider.mjs` directly) performs **all-or-nothing, backed-up, additive patching** of:

1. `server/safety.ts` — adds NVIDIA API key redaction inside `redactSecrets()`.
2. `server.ts` — adds NVIDIA/secretsLoader imports, safe `0600` boot loading, `/v1/providers/status`, and Gemini → NVIDIA → Ollama `/v1/recommended-model` routing.
3. `server/companionRouter.ts` — updates `CompanionRuntime` provider unions, `getActiveAiProvider()`, and `streamConversation()` to preserve Gemini primary → NVIDIA fallback (including runtime-error cascade) → Ollama.

Run standalone preview / apply / rollback:
```bash
node ./integrate-nvidia-provider.mjs ~/Documents/OpenUltron-Complete-Source --dry-run
node ./integrate-nvidia-provider.mjs ~/Documents/OpenUltron-Complete-Source --apply
node ./integrate-nvidia-provider.mjs ~/Documents/OpenUltron-Complete-Source --rollback
```

If any anchor is missing or ambiguous, `integrate-nvidia-provider.mjs` aborts with **zero files modified** and instructs you to apply the manual snippets below.

---

## Manual Integration Snippets (Fallback Only)

### 1. `server/safety.ts` — Redact NVIDIA API Keys

Inside `redactSecrets(input: string)`:
```ts
.replace(/\bnvapi-[0-9A-Za-z_-]{20,}\b/gi, "[REDACTED_NVIDIA_KEY]")
```

### 2. `server.ts` — Load Private `0600` Secrets File on Boot

Near your top-level imports:
```ts
import {
  isNvidiaConfigured,
  getNvidiaStatus,
  createNvidiaChatCompletion,
  streamNvidiaChat,
  DEFAULT_NVIDIA_MODEL,
} from './server/nvidia.ts';
import {
  getSecretsFileStatus,
  loadUserSecretsFile,
} from './server/secretsLoader.ts';

// Load optional user-owned (0600) ~/.config/ultron/secrets.env without overwriting process.env
const bootSecretsLoad = loadUserSecretsFile();
if (bootSecretsLoad.error) {
  console.warn(`[ULTRON Secrets] ${bootSecretsLoad.error}`);
} else if (bootSecretsLoad.loadedVarNames.length > 0) {
  console.info(
    `[ULTRON Secrets] Loaded ${bootSecretsLoad.loadedVarNames.length} variable(s) from private secrets file (${bootSecretsLoad.modeOctal || '0600'}).`,
  );
}
```

Expose non-secret metadata in `GET /v1/providers/status`:
```ts
secretsFile: (() => {
  const sf = getSecretsFileStatus();
  return {
    exists: sf.exists,
    loaded: sf.loaded,
    ownerOk: sf.ownerOk,
    permissionsOk: sf.permissionsOk,
    modeOctal: sf.modeOctal,
    loadedVarCount: sf.loadedVarNames.length,
    loadedVarNames: sf.loadedVarNames,
    error: sf.error,
  };
})(),
```

Keep Gemini as primary in `GET /v1/recommended-model`:
- Prefer `nvidia` only when `ULTRON_PREFER_PROVIDER=nvidia`.
- Otherwise prefer `gemini` when `GEMINI_API_KEY` is configured, then fall back to `nvidia`, then `ollama`.

### 3. `server/companionRouter.ts` — Preserve Gemini Primary + NVIDIA Fallback

Import:
```ts
import {
  isNvidiaConfigured,
  getNvidiaStatus,
  streamNvidiaChat,
} from "./nvidia.ts";
```

In `getActiveAiProvider()` and `streamConversation()`:
1. If `ULTRON_PREFER_PROVIDER=nvidia` and `isNvidiaConfigured()`, use NVIDIA NIM.
2. Else if `isGeminiConfigured()`, use Gemini (primary).
3. If Gemini throws a pre-token runtime error (e.g. 429 / network / quota) and `!controller.signal.aborted`, cascade to `streamNvidiaChat()`.
4. If NVIDIA throws a pre-token runtime error (429 / 5xx / timeout / network / invalid response) and `!controller.signal.aborted`, cascade to local Ollama (`streamOllamaReply()`).
5. Always propagate user-initiated cancellation immediately without retrying or falling back.

### 4. Optional `systemd --user` Drop-In (Ubuntu 26.04.1 LTS)

Use canonical POSIX/systemd variable names (`NVIDIA_API_KEY_1` and `NVIDIA_API_KEY_2`) inside `~/.config/ultron/secrets.env` (never hyphenated AI Studio names):

```ini
# ~/.config/systemd/user/openultron.service.d/override.conf
# Leading '-' allows startup even before secrets.env is created.
# Ensure ~/.config/ultron is mode 0700 and secrets.env is mode 0600.
[Service]
EnvironmentFile=-%h/.config/ultron/secrets.env
```

Reload & restart:
```bash
systemctl --user daemon-reload
systemctl --user restart openultron.service
```
