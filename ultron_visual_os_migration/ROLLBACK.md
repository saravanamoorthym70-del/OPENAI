# Rollback Guide

Each run of `install.sh` prints the exact backup directory path, e.g.:
`~/Documents/OpenUltron-Complete-Source/.ultron-backup-visual-os-YYYYMMDDTHHMMSSZ`

To restore the previous repository state:
```bash
./rollback.sh ~/Documents/OpenUltron-Complete-Source ~/Documents/OpenUltron-Complete-Source/.ultron-backup-visual-os-YYYYMMDDTHHMMSSZ
```

What `rollback.sh` does:
- Verifies `BACKUP_SHA256SUMS` before restoring.
- Restores only files recorded in `backed_up.txt`.
- Removes only files newly created by that install (`created.txt`).
- Refuses to modify `src/ultron/`, `scripts/start-ultron-linux.sh`, `openultron-ydotoold.service`, or `.env`/secret files.
- Re-verifies restored target checksums match the backup.

## Troubleshooting
- **Checksum mismatch**: Do not proceed; re-download or verify archive integrity with `sha256sum -c ultron-visual-os-migration.tar.gz.sha256`.
- **`ydotool` socket missing**: Ensure `openultron-ydotoold.service` is active and `/run/openultron-ydotoold/1000.sock` is accessible to your user.
- **Screen capture denied**: On GNOME Wayland, approve the XDG Desktop Portal permission prompt or install `gnome-screenshot` / `grim` as supported by your compositor.
