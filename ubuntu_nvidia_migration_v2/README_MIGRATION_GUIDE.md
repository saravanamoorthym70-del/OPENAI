# ULTRON NVIDIA Provider Additive Migration Package (v2 — Hardened & Automated)

Target: `~/Documents/OpenUltron-Complete-Source` (Ubuntu 26.04.1 LTS)

## Quick Start

1. Verify archive checksum before extraction:
   ```bash
   sha256sum -c ultron-nvidia-provider-migration-v2.tar.gz.sha256
   ```
2. Extract and enter directory:
   ```bash
   tar -xzf ultron-nvidia-provider-migration-v2.tar.gz
   cd ubuntu_nvidia_migration_v2
   ```
3. Full dry-run preview (additive files + automated integration preflight, zero writes):
   ```bash
   ./install-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source --dry-run --init-secrets-template --apply-integration
   ```
4. Install additive files, create empty `0600` canonical secrets template, and apply automated additive integration (`server/safety.ts`, `server.ts`, `server/companionRouter.ts`):
   ```bash
   ./install-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source --init-secrets-template --apply-integration
   ```
   *(If any target anchor is missing or ambiguous, preflight aborts before writing a single file and directs you to `patches/README_INTEGRATION_SNIPPETS.md`.)*
5. Add your real API keys locally in `~/.config/ultron/secrets.env` (`chmod 600`) using canonical POSIX/systemd variable names:
   - `GEMINI_API_KEY` (primary, preserved)
   - `NVIDIA_API_KEY_1` (NVIDIA Slot 1)
   - `NVIDIA_API_KEY_2` (NVIDIA Slot 2 failover)
6. Verify installation (zero credentials exposed, mocked unit tests + config health check):
   ```bash
   ./verify-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source
   ```
7. On Ubuntu with real keys, run the live read-only probe:
   ```bash
   ~/Documents/OpenUltron-Complete-Source/scripts/check-ai-providers.sh --live
   ```
8. Rollback (if needed):
   - Roll back automated integration edits first:
     ```bash
     node ./integrate-nvidia-provider.mjs ~/Documents/OpenUltron-Complete-Source --rollback
     ```
   - Roll back additive files & `.gitignore`:
     ```bash
     ./rollback-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source
     ```
   *(Your private `~/.config/ultron/secrets.env` is NEVER deleted by rollback.)*

See `NVIDIA_MIGRATION_V2_AUDIT.md` and `new_files/docs/NVIDIA_LOCAL_UBUNTU_MIGRATION_GUIDE.md` for full details.
Zero API keys are included in this archive.
