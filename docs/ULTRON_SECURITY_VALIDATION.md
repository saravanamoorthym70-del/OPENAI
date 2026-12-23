# ULTRON — Security Validation Report

## 1. Fixes Applied in This Integration Pass

1. **Per-User Permission Isolation Bug Fixed (`server.ts`)**:
   - Previously, `resolveUserId` near `/v1/permissions` read `authed.user?.id || 'local'`, whereas `SessionAuthManager` (`server/security.ts`) populates `req.userId` and `req.authUser.id`. As a result, permission API calls collapsed onto the shared `'local'` key instead of the signed-in user.
   - Now `resolveUserId` aliases the canonical `getUserId` helper (`(req as AuthedRequest).userId || 'local-default'`), ensuring every user's permission scopes are strictly isolated.

2. **Legacy Approval Stubs Hardened (`server.ts`)**:
   - Previously, `POST /v1/approvals/:id/approve` and `POST /v1/approvals/:id/deny` unconditionally returned `{ approved: true }` / `{ denied: true }` without checking user ownership or whether an approval existed.
   - Now both routes require authentication, inspect only the caller's own real UAE pending approvals and user-owned legacy approvals, record audit events, return `409` if already resolved, and return `404` for unknown or cross-user IDs.
   - `GET /v1/approvals/pending` now filters by the authenticated caller's `userId`.

3. **Terminal Scope Alignment (`server/terminalExecutor.ts`)**:
   - Aligned 6 Level-1 read-only classifications from unregistered `"terminal.inspect"` to canonical `"terminal.read"`. Mutating commands (`"terminal.execute_mutating"`) remain strictly Level 2 requiring explicit approval. Unknown scopes still fail closed.

4. **Shared Auth Gating & Cross-User Isolation**:
   - `/v1/voice/*`, `/v1/uae/*`, `/v1/reliability/*`, `/v1/readiness/*`, `/v1/realtime/*`, `/v1/engineering/*`, and `/v1/approvals/*` are all mounted under the `/v1` `SessionAuthManager` middleware.
   - Automated tests verified unauthenticated HTTP `401` across all Unified Voice OS routes and cross-user HTTP `404` on `/v1/uae/tasks/:taskId`, `/v1/voice/context?conversationId=...`, and `/v1/approvals/:id/approve`.

5. **Emergency Stop Propagation**:
   - Both UVIB `/v1/voice/stop-all` and URDIE `onEmergencyStop` cancel active UAE tasks (`uaeEngine.stopAll(userId)`), cancel active terminal jobs (`terminalExecutor.cancelAllForUser(userId)`), and invoke `companion.triggerGlobalStop(reason)`.

## 2. Baseline Security Controls Preserved

- **No Hardcoded Secrets**: No API keys, tokens, or credentials added to source, tests, docs, or migration archives.
- **No `shell=True` Execution**: `TerminalExecutor` spawns validated `argv` arrays with `shell: false`, workspace root confinement, timeouts, cancellation, and secret redaction.
- **Secret Redaction**: Output previews, audit logs, and memory writes pass through `redactSecrets()`.
- **Level 3 Hard Block**: `system.root_shell` remains permanently blocked; 0 Level-3 tools are registered in `UniversalToolRegistry`.
- **Protected Paths Untouched**: `src/ultron/`, `scripts/start-ultron-linux.sh`, and `local_agent/ultron_linux_agent.py` were not modified. `~/.config/ultron/secrets.env` was never read or logged.
- **Sentinel Mode Hardening Preserved**: Origin checks, bounded queues, per-user state isolation, and static `/sentinel` headers from the prior audit remain intact.

## 3. Host-Only Security Checks Still Pending

- Verify `~/.config/ultron/secrets.env` ownership and `0600` file permissions on the target Ubuntu laptop (automated read-only check included in `scripts/ultron-universal-voice-host-test.sh`).
- Verify `openultron-ydotoold.service` socket permissions restrict access to the authorized desktop user.
- Verify firewall/bind policy keeps local Linux agent (`127.0.0.1:47821`) bound exclusively to loopback.
