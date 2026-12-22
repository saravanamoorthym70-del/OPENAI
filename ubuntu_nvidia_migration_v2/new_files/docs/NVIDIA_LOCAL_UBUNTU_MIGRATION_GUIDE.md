# ULTRON — Secure NVIDIA AI Provider Migration Guide (v2 — Ubuntu 26.04.1 LTS)

Target installation: `~/Documents/OpenUltron-Complete-Source`

> **Important Honesty Note:**
> Google AI Studio Secrets exist only inside the AI Studio cloud container and are **not** accessible from your local Ubuntu workstation.
> This migration archive contains **zero API keys** — only canonical variable names and empty template placeholders.
> Do **not** assume NVIDIA works on your local Ubuntu machine until you populate `~/.config/ultron/secrets.env` locally and run a live probe (`./scripts/check-ai-providers.sh --live`).

---

## 1. Canonical Environment Variable Names (Ubuntu / bash / systemd)

Hyphenated Google AI Studio secret names (`NVIDIABuild-Autogen-11` and `NVIDIABuild-Autogen-42`) are **not** valid POSIX shell identifiers and can fail when parsed by bash `source` or older systemd `EnvironmentFile=` parsers.

| Purpose | Recommended Ubuntu / systemd Name | Container Compatibility |
| :--- | :--- | :--- |
| Primary AI provider (preserved) | `GEMINI_API_KEY` | Same everywhere |
| NVIDIA NIM Key Slot 1 | `NVIDIA_API_KEY_1` | Fallback read for legacy AI Studio name |
| NVIDIA NIM Key Slot 2 (failover) | `NVIDIA_API_KEY_2` | Fallback read for legacy AI Studio name |
| Provider preference override | `ULTRON_PREFER_PROVIDER` | Blank = Gemini → NVIDIA → Ollama |

`configs/ultron/secrets.env.example` uses **only** canonical POSIX/systemd variable names. `server/nvidiaHealthCheck.ts` emits a warning if hyphenated legacy variable names are detected.

---

## 2. What Is Included in v2

| File | Purpose |
| :--- | :--- |
| `install-nvidia-migration.sh` | Hardened non-destructive installer. ALL symlink checks (secrets file, secrets dir, parent dirs under `$HOME`, repo subdirs, `.gitignore`), dependency checks (`server/safety.ts` + `redactSecrets`), and optional integration preflight run **before any backup dir or write**. |
| `integrate-nvidia-provider.mjs` | Zero-dependency Node.js ESM automated integrator for `server/safety.ts`, `server.ts`, and `server/companionRouter.ts`. Unique-anchor matching, all-or-nothing refusal on conflicts, atomic backup + rollback-on-error, post-patch routing verification, and `--rollback`. |
| `verify-nvidia-migration.sh` | Verifies SHA-256 sums, script syntax, zero secret leakage, canonical template names, `redactSecrets()` export, `0600` permissions, mocked tests (`secretsLoader.test.ts`, `nvidia.test.ts`, `providerRouting.test.ts`), and health check. |
| `rollback-nvidia-migration.sh` | Rolls back additive installs & `.gitignore` cleanly, or delegates `integration-*` backup manifests to `integrate-nvidia-provider.mjs --rollback`. Never deletes `~/.config/ultron/secrets.env`. |
| `new_files/server/secretsLoader.ts` | Private user-owned (`0600`) secrets loader with symlink refusal, UID check, strict allowlist, zero shell eval, and `process.env` precedence. |
| `new_files/server/nvidia.ts` | Dual-key NVIDIA NIM client with HTTPS/loopback URL enforcement, circuit breaker (429/quota/5xx), timeouts, and Slot 1 → Slot 2 failover. |
| `new_files/server/nvidiaHealthCheck.ts` | Zero-leakage health-check CLI with canonical variable warnings and optional `--live` probe. |
| `new_files/server/providerRouting.test.ts` | Mocked routing verification test suite (canonical names, Gemini → NVIDIA → Ollama order, Slot 1 → Slot 2 429 failover). |
| `new_files/configs/ultron/secrets.env.example` | Canonical POSIX/systemd variable-names-only template (empty values). |
| `new_files/scripts/check-ai-providers.sh` | Executable wrapper around `server/nvidiaHealthCheck.ts`. |
| `patches/README_INTEGRATION_SNIPPETS.md` | Manual fallback snippets if automated anchor matching refuses a heavily customized file. |

### Protected Paths (Never Touched or Overwritten)
- `src/ultron/` (including `src/ultron/server/linux_desktop_control.py`)
- `scripts/start-ultron-linux.sh` and `scripts/start-ultron-unified.sh`
- `openultron-ydotoold.service`
- `scripts/ultron-health-check.sh`
- `.env`, `secrets.env`, `~/.config/ultron/secrets.env`
- User data / memory stores (`.ultron/`, `agent-pairing.json`, `*.sqlite`, `*.db`, `*.jsonl`)

---

## 3. Step-by-Step Installation on Ubuntu 26.04.1 LTS

### Step 1: Verify the archive checksum before extracting
```bash
sha256sum -c ultron-nvidia-provider-migration-v2.tar.gz.sha256
```

### Step 2: Extract into a temporary folder
```bash
mkdir -p ~/tmp-ultron-nvidia-v2
tar -xzf ultron-nvidia-provider-migration-v2.tar.gz -C ~/tmp-ultron-nvidia-v2
cd ~/tmp-ultron-nvidia-v2/ubuntu_nvidia_migration_v2
```

### Step 3: Run a full dry-run preview (zero writes)
```bash
./install-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source --dry-run --init-secrets-template --apply-integration
```

### Step 4: Install additive files, create `0600` canonical template, and apply automated integration
```bash
./install-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source --init-secrets-template --apply-integration
```

### Step 5: Add your real API keys locally (manual — never in Git or chat)
```bash
chmod 600 ~/.config/ultron/secrets.env
nano ~/.config/ultron/secrets.env
```
Populate `GEMINI_API_KEY` (preserves Gemini primary), `NVIDIA_API_KEY_1`, and optionally `NVIDIA_API_KEY_2`.

Optional systemd user drop-in:
```ini
# ~/.config/systemd/user/openultron.service.d/override.conf
[Service]
EnvironmentFile=-%h/.config/ultron/secrets.env
```
```bash
systemctl --user daemon-reload
systemctl --user restart openultron.service
```

### Step 6: Verify locally and test live NVIDIA connectivity
```bash
./verify-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source
cd ~/Documents/OpenUltron-Complete-Source
./scripts/check-ai-providers.sh --live
```

---

## 4. Rollback

```bash
# 1. Roll back automated integration edits (server/safety.ts, server.ts, server/companionRouter.ts)
node ./integrate-nvidia-provider.mjs ~/Documents/OpenUltron-Complete-Source --rollback

# 2. Roll back additive files and .gitignore
./rollback-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source
```
Your private `~/.config/ultron/secrets.env` is always preserved untouched.
