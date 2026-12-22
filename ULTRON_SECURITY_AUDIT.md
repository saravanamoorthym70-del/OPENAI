# ULTRON Security Audit Report (PRHV)

## Verification Scope
- **Automated Test Verified**: Security gates exercised across `server/security.test.ts`, `server/safety.test.ts`, `server/permissionManager.test.ts`, `server/permissionsRouter.test.ts`, `server/terminalExecutor.test.ts`, `server/systemTools.test.ts`, `server/universalActionEngine.test.ts`, `server/reliabilityEngine.test.ts`, and `server/prhvIntegration.test.ts`.
- **Cloud-Container Verified**: Live `ReadinessEngine` runtime self-check verifies `system.root_shell` blocks at Level 3 (`allowed: false, level: 3`) and `/v1/readiness/*` sets `Cache-Control: no-store` behind `authManager.middleware`.
- **Ubuntu Host Verified**: **PENDING** (`~/.config/ultron/secrets.env` `0600` check and `openultron-ydotoold.service` host boundary check).

## Audit Findings Matrix

| Control | Requirement | Result | Evidence |
| :--- | :--- | :--- | :--- |
| Authentication | Unauthenticated `/v1/*` calls rejected | **PASS (Automated)** | `401` enforced by `authManager.middleware` across `/v1/uae`, `/v1/reliability`, `/v1/readiness`, `/v1/permissions`. |
| Session & Cross-User Isolation | Users cannot inspect/stop/rollback other users' tasks or read other users' memory | **PASS (Automated)** | `404` returned on cross-user UAE/RRS access; `PersistentMemoryStore` strictly scoped by `userId`. |
| Permission Levels 1/2/3 | Level 1 auto, Level 2 explicit approval, Level 3 permanently blocked | **PASS (Automated + Runtime)** | Level 3 (`system.root_shell`, `system.disk_destroy`) cannot be granted even by admins or tampered state. |
| Single-Use Approval & Expiry | Approvals SHA-256 bound, single-use, TTL-enforced | **PASS (Automated)** | Expired approvals return `409`; replay denied; UAE and TerminalExecutor both enforce binding. |
| Tool Registry Validation | Unregistered tools rejected | **PASS (Automated)** | `UniversalToolRegistry.resolve()` & `validateInvocation()` deny unknown/unregistered tools. |
| Terminal Execution Safety | `argv` with `shell=False`, workspace restriction, blocked destructive Git | **PASS (Automated)** | Verified in `server/terminalExecutor.test.ts`. |
| Filesystem & Symlink Protection | Escape outside allowed roots blocked | **PASS (Automated)** | Verified in `server/systemTools.test.ts`. |
| Secret Redaction & Headers | Keys/tokens redacted in audit, logs, RRS export, readiness responses | **PASS (Automated)** | Google (`AIza...`), NVIDIA (`nvapi-...`), GitHub, Slack, Bearer, and prefixed env vars (`ULTRON_AGENT_TOKEN=...`) redacted; `Cache-Control: no-store` set. |
| Emergency Stop & Rollback Safety | No auto-retry on mutating ops; verified rollback statuses | **PASS (Automated)** | Mutating retries return `409`; `stopAll` cancels active tasks/jobs cleanly. |
| Protected Files Integrity | No edits or leaks of `.env`, `secrets.env`, `src/ultron/`, `scripts/start-ultron-linux.sh`, `openultron-ydotoold.service` | **PASS (Verified)** | Confirmed excluded from `ultron-prhv-migration.tar.gz` and untouched in workspace. |
