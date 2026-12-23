# ULTRON — Additive Migration Guide

Archive: `ultron-universal-voice-os-integration.tar.gz`  
Checksum file: `ultron-universal-voice-os-integration.tar.gz.sha256`

This package contains **only** the additive/modified Universal Voice OS integration files, tests, host validation script, and documentation. It excludes `.env`, secrets, caches, memory files, `node_modules`, and build outputs.

## 1. Files Included in the Archive

**Modified existing files**:
- `server.ts` — Wires single shared instances of `PermissionManager`, `UniversalToolRegistry`, `TerminalExecutor`, `UniversalActionEngine`, `ReliabilityEngine`, `ReadinessEngine`, and `VoiceIntelligenceBridge`; mounts `/v1/voice`, `/v1/uae`, `/v1/reliability`, `/v1/readiness`; calls `companion.setVoiceBridge(voiceBridge)`; fixes `resolveUserId` -> `getUserId`; hardens `/v1/approvals/*`; propagates URDIE `onEmergencyStop` and shutdown cleanup.
- `server/terminalExecutor.ts` — Aligns 6 Level-1 read-only scope strings from `"terminal.inspect"` to canonical `"terminal.read"`.

**New files**:
- `scripts/ultron-universal-voice-host-test.sh`
- `server/universalVoiceIntegration.test.ts`
- `docs/ULTRON_UNIVERSAL_VOICE_INTEGRATION_AUDIT.md`
- `docs/ULTRON_UNIVERSAL_VOICE_ARCHITECTURE.md`
- `docs/ULTRON_VOICE_CAPABILITY_MATRIX.md`
- `docs/ULTRON_END_TO_END_TEST_REPORT.md`
- `docs/ULTRON_SECURITY_VALIDATION.md`
- `docs/ULTRON_UBUNTU_HOST_VALIDATION.md`
- `docs/ULTRON_KNOWN_LIMITATIONS.md`
- `docs/ULTRON_MIGRATION_GUIDE.md`
- `docs/ULTRON_ROLLBACK_GUIDE.md`

**Protected files NOT in archive and NOT modified**:
- `src/ultron/`
- `scripts/start-ultron-linux.sh`
- `local_agent/ultron_linux_agent.py`
- `~/.config/ultron/secrets.env`

## 2. Preflight & Checksum Verification

From the target ULTRON repository root:

```bash
sha256sum -c ultron-universal-voice-os-integration.tar.gz.sha256
tar -tzf ultron-universal-voice-os-integration.tar.gz
```

Confirm none of the listed paths match protected files or `.env` files.

## 3. Backup Existing Modified Files

```bash
BACKUP_DIR=".ultron-backup-$(date -u '+%Y%m%dT%H%M%SZ')"
mkdir -p "$BACKUP_DIR/server"
cp -a server.ts "$BACKUP_DIR/server.ts"
cp -a server/terminalExecutor.ts "$BACKUP_DIR/server/terminalExecutor.ts"
echo "Backup created at $BACKUP_DIR"
```

## 4. Dry-Run Preview

```bash
TMP_PREVIEW=$(mktemp -d)
tar -xzf ultron-universal-voice-os-integration.tar.gz -C "$TMP_PREVIEW"
diff -u server.ts "$TMP_PREVIEW/server.ts" || true
diff -u server/terminalExecutor.ts "$TMP_PREVIEW/server/terminalExecutor.ts" || true
rm -rf "$TMP_PREVIEW"
```

## 5. Apply & Verify

```bash
tar -xzf ultron-universal-voice-os-integration.tar.gz
chmod +x scripts/ultron-universal-voice-host-test.sh
npx tsx --test server/universalVoiceIntegration.test.ts server/prhvIntegration.test.ts server/permissionManager.test.ts
npm run build
bash scripts/ultron-universal-voice-host-test.sh
```
