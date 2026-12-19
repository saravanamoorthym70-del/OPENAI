# Ultron Final Release — Ubuntu Migration Guide

> **Non-Destructive Policy:**
> - **Never** replace `~/Documents/OpenUltron-Complete-Source/src/ultron/` (your existing Python backend) with the cloud Node.js `server.ts`.
> - **Never** overwrite modified files without reviewing diffs and creating a backup first.
> - `install-ultron-migration.sh` verifies SHA-256 checksums, detects conflicts, creates timestamped backups, and refuses to overwrite conflicting files unless `--overwrite-conflicts` is explicitly passed.

---

## 1. Extract & Verify Package Integrity

```bash
tar -xzf ultron-ubuntu-migration-package.tar.gz
cd ultron-ubuntu-migration-package
sha256sum -c SHA256SUMS.txt
```

## 2. Dry-Run Install & Preflight Check

```bash
chmod +x install-ultron-migration.sh verify-ultron-migration.sh rollback-ultron-migration.sh
./install-ultron-migration.sh ~/Documents/OpenUltron-Complete-Source --dry-run
./verify-ultron-migration.sh ~/Documents/OpenUltron-Complete-Source
```

## 3. Apply Safe Non-Destructive Install

```bash
./install-ultron-migration.sh ~/Documents/OpenUltron-Complete-Source
```

If any existing file conflicts, review the printed `diff -u` command first before passing `--overwrite-conflicts`.

## 4. Launch ULTRON (Unified Single Command)

```bash
cd ~/Documents/OpenUltron-Complete-Source
./scripts/start-ultron-unified.sh
```

`start-ultron-unified.sh` automatically:
1. Detects Wayland vs X11.
2. Checks `/run/openultron-ydotoold/$(id -u).sock` readiness.
3. Starts `local_agent/ultron_linux_agent.py` on `127.0.0.1:47821` (if not already running) and stops it cleanly when Ultron exits.
4. Delegates to your existing `./scripts/start-ultron-linux.sh` when `src/ultron/` is present (preserving your Python/Tauri backend), or starts `server.ts` otherwise.

## 5. Run Host Verification (With Automated Tests)

```bash
./verify-ultron-migration.sh ~/Documents/OpenUltron-Complete-Source --with-tests
```

## 6. Safe Rollback (Anytime)

```bash
./rollback-ultron-migration.sh ~/Documents/OpenUltron-Complete-Source "$BACKUP_DIR" --dry-run
./rollback-ultron-migration.sh ~/Documents/OpenUltron-Complete-Source "$BACKUP_DIR"
```
