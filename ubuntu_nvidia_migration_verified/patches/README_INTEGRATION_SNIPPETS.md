# Manual Integration Snippets (Non-Destructive)

To protect your existing modifications in `~/Documents/OpenUltron-Complete-Source`,
`install-nvidia-migration.sh` does **NOT** overwrite `server.ts`,
`server/companionRouter.ts`, `server/safety.ts`, or anything in `src/ultron/`.

Apply these small additive edits after running `install-nvidia-migration.sh`.

---

## 1. `server/safety.ts` — Redact NVIDIA API Keys

Inside `redactSecrets(input: string)`:
```ts
.replace(/\bnvapi-[0-9A-Za-z_-]{20,}\b/gi, "[REDACTED_NVIDIA_KEY]")
```

---

## 2. `server.ts` — Load Private `0600` Secrets File on Boot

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

---

## 3. `server/companionRouter.ts` — Preserve Gemini Primary + NVIDIA Fallback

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
3. If Gemini throws a runtime error (e.g. 429 / network / quota) and `isNvidiaConfigured()`, catch and stream via `streamNvidiaChat()`.
4. Else if Gemini is unconfigured and `isNvidiaConfigured()`, use NVIDIA NIM.
5. Else fall back to local Ollama.

---

## 4. Optional `systemd --user` Drop-In (Ubuntu 26.04.1 LTS)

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
