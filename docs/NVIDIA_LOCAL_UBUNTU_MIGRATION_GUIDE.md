# ULTRON — Secure NVIDIA AI Provider Migration Guide (Ubuntu 26.04.1 LTS)

Target installation: `~/Documents/OpenUltron-Complete-Source`

> **Important Honesty Note:**
> Google AI Studio Secrets exist only inside the AI Studio cloud container and are **not** accessible from your local Ubuntu workstation.
> This migration archive contains **zero API keys** — only variable names and empty template placeholders.
> Do **not** assume NVIDIA works on your local Ubuntu machine until you populate `~/.config/ultron/secrets.env` locally and run a live probe (`./scripts/check-ai-providers.sh --live`).

---

## 1. What Is Included (Additive Only)

| File | Purpose |
| :--- | :--- |
| `new_files/server/secretsLoader.ts` | Private user-owned (`0600`) secrets loader with symlink refusal, UID check, strict allowlist, zero shell eval, and `process.env` precedence. |
| `new_files/server/secretsLoader.test.ts` | Unit tests for permissions, symlink blocking, env precedence, and zero-leakage health check. |
| `new_files/server/nvidia.ts` | Dual-key NVIDIA NIM client with HTTPS/loopback URL enforcement, circuit breaker (429/quota/5xx), timeouts, and automatic Slot 1 → Slot 2 failover. |
| `new_files/server/nvidia.test.ts` | Mocked unit tests for NVIDIA NIM provider (never uses real secrets or makes outbound calls). |
| `new_files/server/nvidiaHealthCheck.ts` | Zero-leakage health-check CLI verifying secrets file, `.gitignore`, provider order, and optional `--live` probe. |
| `new_files/configs/ultron/secrets.env.example` | Variable-names-only template (never contains keys). |
| `new_files/scripts/check-ai-providers.sh` | Executable wrapper around `server/nvidiaHealthCheck.ts`. |
| `new_files/docs/NVIDIA_PROVIDER_INTEGRATION.md` | Provider architecture & failover specification. |
| `new_files/docs/NVIDIA_LOCAL_UBUNTU_MIGRATION_GUIDE.md` | This guide. |
| `patches/README_INTEGRATION_SNIPPETS.md` | Manual, non-destructive snippets for wiring `server.ts`, `server/companionRouter.ts`, `server/safety.ts`, and systemd `EnvironmentFile`. |
| `install-nvidia-migration.sh` | Non-destructive installer with checksum validation, protected-path guards, conflict refusal, `--dry-run`, `--init-secrets-template`, and backups. |
| `verify-nvidia-migration.sh` | Post-install verifier checking SHA-256 checksums, zero secret leakage, protected files, `0600` permissions, unit tests, and config health check. |
| `rollback-nvidia-migration.sh` | Safe rollback restoring `.gitignore` / backups and removing added files without ever deleting `~/.config/ultron/secrets.env`. |

### Protected Paths (Never Touched or Overwritten)
- `src/ultron/` (including `src/ultron/server/linux_desktop_control.py`)
- `scripts/start-ultron-linux.sh`
- `openultron-ydotoold.service`
- `scripts/ultron-health-check.sh`
- `server.ts`, `server/companionRouter.ts`, `server/safety.ts`
- `.env`, `secrets.env`, `~/.config/ultron/secrets.env`

---

## 2. Step-by-Step Installation on Ubuntu 26.04.1 LTS

### Step 1: Verify the archive checksum before extracting
```bash
sha256sum -c ultron-nvidia-provider-migration.tar.gz.sha256
```

### Step 2: Extract into a temporary folder
```bash
mkdir -p ~/tmp-ultron-nvidia-migration
tar -xzf ultron-nvidia-provider-migration.tar.gz -C ~/tmp-ultron-nvidia-migration
cd ~/tmp-ultron-nvidia-migration/ubuntu_nvidia_migration
```

### Step 3: Run a dry-run preview (makes zero changes)
```bash
./install-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source --dry-run
```

### Step 4: Install additive files & create the empty `0600` secrets template
```bash
./install-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source --init-secrets-template
```
This will:
- Verify `SHA256SUMS.txt` first.
- Add only new additive files (refusing to overwrite conflicts unless `--overwrite-conflicts` is passed).
- Safely append secret exclusion rules to `.gitignore` (with automatic backup).
- Create `~/.config/ultron` (`0700`) and copy an **empty** `~/.config/ultron/secrets.env` (`0600`) only if it does not already exist.

### Step 5: Wire existing backend files using `patches/README_INTEGRATION_SNIPPETS.md`
Because your local `server.ts` and `server/companionRouter.ts` may contain existing user modifications, the installer intentionally leaves them untouched. Review and apply the short additive snippets in `patches/README_INTEGRATION_SNIPPETS.md` to:
- Load `loadUserSecretsFile()` at boot in `server.ts`.
- Keep Gemini as primary and enable NVIDIA fallback in `server/companionRouter.ts`.
- Add `nvapi-` redaction to `server/safety.ts`.

### Step 6: Add your real API keys locally (never paste them into Git or chat)
```bash
chmod 600 ~/.config/ultron/secrets.env
nano ~/.config/ultron/secrets.env
```
Fill in `GEMINI_API_KEY` (to preserve Gemini primary) and `NVIDIA_API_KEY_1` / `NVIDIA_API_KEY_2` (or `NVIDIABuild-Autogen-11` / `NVIDIABuild-Autogen-42`).

Alternatively, pass them via your systemd user service:
```ini
# ~/.config/systemd/user/openultron.service.d/override.conf
[Service]
EnvironmentFile=%h/.config/ultron/secrets.env
```
Then reload:
```bash
systemctl --user daemon-reload
systemctl --user restart openultron.service
```

### Step 7: Verify installation and test live NVIDIA connectivity
```bash
# Config-only verification (no outbound API calls, zero credentials printed)
./verify-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source

# Live read-only probe against NVIDIA NIM /models (requires real keys in Ubuntu)
cd ~/Documents/OpenUltron-Complete-Source
./scripts/check-ai-providers.sh --live
```

---

## 3. Rollback

To cleanly remove all files added by this migration and restore `.gitignore` / any backed-up files (while preserving your private `~/.config/ultron/secrets.env`):

```bash
./rollback-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source
```

---

## 4. Verification Matrix

| Check | Status in Build Environment | Requires Physical Ubuntu / Real Keys |
| :--- | :--- | :--- |
| Secrets file `0600`, ownership & symlink rejection | Verified via automated unit tests & mock Ubuntu install | Verify on real `~/.config/ultron/secrets.env` after setup |
| Zero credentials in archive & health-check output | Verified via automated scan & checksum | Re-verified automatically by `verify-nvidia-migration.sh` |
| Install, idempotency, conflict abort & rollback | Verified in isolated mock Ubuntu directory | Run `--dry-run` first on real `~/Documents/OpenUltron-Complete-Source` |
| Dual-key NVIDIA failover (429 / quota / 5xx) | Verified with mocked HTTP responses | Real rate-limit / quota failover requires real NVIDIA keys |
| Live NVIDIA NIM request from Ubuntu workstation | **NOT verified from Ubuntu** | Run `./scripts/check-ai-providers.sh --live` locally |
| Wayland / `ydotool` / Dell Latitude 5520 hardware | Not modified & not tested here | Physical Ubuntu 26.04.1 LTS machine |
