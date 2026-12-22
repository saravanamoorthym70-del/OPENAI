# ULTRON NVIDIA Provider Additive Migration Package (v3 — Final Security Hardening)

Target: `~/Documents/OpenUltron-Complete-Source` (Ubuntu 26.04.1 LTS)

## Quick Start

1. Verify archive checksum before extraction:
   ```bash
   sha256sum -c ultron-nvidia-provider-migration-v3.tar.gz.sha256
   ```
2. Extract and enter directory:
   ```bash
   tar -xzf ultron-nvidia-provider-migration-v3.tar.gz
   cd ubuntu_nvidia_migration_v3
   ```
3. *(Optional)* Run the reproducible self-contained test harness (zero real keys, zero network calls):
   ```bash
   node ./tests/run-v3-test-harness.mjs
   ```
4. Full dry-run preview (zero writes):
   ```bash
   ./install-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source --dry-run --init-secrets-template --apply-integration
   ```
5. Transactional install + empty `0600` canonical secrets template + automated Gemini → NVIDIA → Ollama integration:
   ```bash
   ./install-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source --init-secrets-template --apply-integration
   ```
6. Add your real API keys locally in `~/.config/ultron/secrets.env` (`chmod 600`) using canonical POSIX/systemd variable names:
   - `GEMINI_API_KEY` (primary, preserved)
   - `NVIDIA_API_KEY_1` (secondary Slot 1)
   - `NVIDIA_API_KEY_2` (secondary Slot 2 failover)
7. Verify installation (zero credentials exposed):
   ```bash
   ./verify-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source
   ```
8. On Ubuntu with real keys, verify live NVIDIA connectivity:
   ```bash
   ~/Documents/OpenUltron-Complete-Source/scripts/check-ai-providers.sh --live
   ```
9. Rollback (if needed):
   ```bash
   node ./integrate-nvidia-provider.mjs ~/Documents/OpenUltron-Complete-Source --rollback
   ./rollback-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source
   ```
   *(Your private `~/.config/ultron/secrets.env` is NEVER deleted by rollback.)*

See `NVIDIA_MIGRATION_V3_AUDIT.md` and `new_files/docs/NVIDIA_LOCAL_UBUNTU_MIGRATION_GUIDE.md` for full details.
Zero API keys are included in this archive.
