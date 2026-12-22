# Installation Steps (Ubuntu Host)

1. Verify archive checksum: `sha256sum -c ultron-autonomous-control-migration.tar.gz.sha256`
2. Extract: `tar -xzf ultron-autonomous-control-migration.tar.gz`
3. Preflight: `./ultron_autonomous_control_migration/preflight.sh ~/Documents/OpenUltron-Complete-Source`
4. Dry-run: `./ultron_autonomous_control_migration/install.sh --dry-run ~/Documents/OpenUltron-Complete-Source`
5. Install: `./ultron_autonomous_control_migration/install.sh ~/Documents/OpenUltron-Complete-Source`
6. Verify: `./ultron_autonomous_control_migration/verify.sh ~/Documents/OpenUltron-Complete-Source`
