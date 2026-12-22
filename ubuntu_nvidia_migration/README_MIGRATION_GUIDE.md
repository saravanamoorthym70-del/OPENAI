# ULTRON NVIDIA Provider Additive Migration Package

Target: `~/Documents/OpenUltron-Complete-Source` (Ubuntu 26.04.1 LTS)

Quick start:
1. `sha256sum -c ultron-nvidia-provider-migration.tar.gz.sha256`
2. Extract and `cd ubuntu_nvidia_migration`
3. Dry run: `./install-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source --dry-run`
4. Install + empty `0600` template: `./install-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source --init-secrets-template`
5. Review `patches/README_INTEGRATION_SNIPPETS.md` for optional additive backend wiring
6. Add your own keys locally to `~/.config/ultron/secrets.env` (`chmod 600`)
7. Verify config: `./verify-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source`
8. Test live NVIDIA connectivity on Ubuntu: `~/Documents/OpenUltron-Complete-Source/scripts/check-ai-providers.sh --live`
9. Rollback if needed: `./rollback-nvidia-migration.sh ~/Documents/OpenUltron-Complete-Source`

See `new_files/docs/NVIDIA_LOCAL_UBUNTU_MIGRATION_GUIDE.md` for full details.
Zero API keys are included in this archive.
