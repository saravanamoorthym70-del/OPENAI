# Installation Guide (Ubuntu 26.04.1 LTS — GNOME Wayland)

1. Extract the archive into a temporary directory:
   ```bash
   tar -xzf ultron-visual-os-migration.tar.gz
   cd ultron_visual_os_migration
   sha256sum -c SHA256SUMS
   ```
2. Run the read-only preflight check against your repository:
   ```bash
   ./preflight.sh ~/Documents/OpenUltron-Complete-Source
   ```
3. Preview the exact planned file changes:
   ```bash
   ./install.sh --dry-run ~/Documents/OpenUltron-Complete-Source
   ```
4. Apply the update (creates a timestamped backup with checksums and automatically rolls back on error):
   ```bash
   ./install.sh ~/Documents/OpenUltron-Complete-Source
   ```
5. Verify installed checksums, Python compilation, and unit tests:
   ```bash
   ./verify.sh ~/Documents/OpenUltron-Complete-Source
   ```
6. Re-running `./install.sh` is safe and idempotent — identical files are skipped.
