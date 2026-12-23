# ULTRON — Rollback Guide

Use this guide if you need to cleanly revert the `ultron-universal-voice-os-integration.tar.gz` upgrade on your local repository or Ubuntu host.

## 1. Option A — Restore from Pre-Migration Backup (Recommended)

Replace `<BACKUP_DIR>` with the directory created during migration (e.g. `.ultron-backup-20261223T050000Z`):

```bash
cp -a "<BACKUP_DIR>/server.ts" server.ts
cp -a "<BACKUP_DIR>/server/terminalExecutor.ts" server/terminalExecutor.ts
```

Remove the newly added files (none of these overwrite prior project files):

```bash
rm -f scripts/ultron-universal-voice-host-test.sh \
      server/universalVoiceIntegration.test.ts \
      docs/ULTRON_UNIVERSAL_VOICE_INTEGRATION_AUDIT.md \
      docs/ULTRON_UNIVERSAL_VOICE_ARCHITECTURE.md \
      docs/ULTRON_VOICE_CAPABILITY_MATRIX.md \
      docs/ULTRON_END_TO_END_TEST_REPORT.md \
      docs/ULTRON_SECURITY_VALIDATION.md \
      docs/ULTRON_UBUNTU_HOST_VALIDATION.md \
      docs/ULTRON_KNOWN_LIMITATIONS.md \
      docs/ULTRON_MIGRATION_GUIDE.md \
      docs/ULTRON_ROLLBACK_GUIDE.md
```

## 2. Option B — Targeted Git Restore (Safe, Non-Destructive)

Only if you have no unrelated local edits to `server.ts` or `server/terminalExecutor.ts`:

```bash
git diff server.ts server/terminalExecutor.ts
git restore server.ts server/terminalExecutor.ts
```

Avoid `git reset --hard` or `git clean -fd`.

## 3. Post-Rollback Verification

1. Restart the ULTRON backend server.
2. Confirm `GET /health` returns HTTP `200`.
3. Note: after rollback, `/v1/voice`, `/v1/uae`, `/v1/reliability`, and `/v1/readiness` will revert to returning HTTP `501`, and `/v1/approvals/:id/approve` and `/deny` will revert to their legacy stub behavior.
4. No protected files (`src/ultron/`, `scripts/start-ultron-linux.sh`, `local_agent/ultron_linux_agent.py`, `~/.config/ultron/secrets.env`) are touched during either migration or rollback.
