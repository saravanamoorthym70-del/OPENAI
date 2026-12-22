# ULTRON Autonomous Linux Control — Architecture

## Components
1. **Permission Manager (`server/permissionManager.ts`)**
   - Central policy for Level 1 (autonomous), Level 2 (confirmation / optional time-bounded runtime grant), and Level 3 (hard-blocked).
   - Tracks domain scope groups (`filesystem`, `terminal`, `browser`, `apps`, `desktop`, `system`), granular scopes, TTL grants, revoke / revoke-all, capability registry, and redacted audit events.
2. **Terminal Execution Engine (`server/terminalExecutor.ts`)**
   - Argv-based execution (`shell: false`, `detached: true`) supporting `run_command` and `run_terminal_command`.
   - Single-use hash-bound approvals, concurrency limits, output caps, secret redaction, timeout enforcement, and process-group cancellation.
3. **System & File Tools (`server/systemTools.ts` + `local_agent/ultron_linux_agent.py`)**
   - `list_directory`, `search_files`, `copy_file`, `make_directory`, `list_processes`, `list_services`, `get_installed_apps`.
4. **Unified Control API (`server/permissionsRouter.ts` + `server.ts`)**
   - `/v1/permissions`, `/v1/permissions/:scope`, `/v1/permissions/:scope/grant`, `/v1/permissions/:scope/revoke`, `/v1/permissions/revoke-all`, `/v1/permissions/audit`
   - `/v1/capabilities/registry`
   - `/v1/terminal/execute`, `/v1/terminal/approvals/:id/decide`, `/v1/terminal/jobs`, `/v1/terminal/cancel/:jobId`
   - `/v1/system/tools/:tool`
   - `/v1/orchestrator/run`, `/v1/orchestrator/tasks`, `/v1/orchestrator/cancel/:taskId`, `/v1/orchestrator/stop-all`
5. **Frontend System Control Panel (`frontend/src/pages/SystemControlPage.tsx`, `frontend/src/lib/systemControlApi.ts`)**
   - Mounted at `/system-control` with Permissions, Capabilities, Terminal, System Tools, and Audit tabs.
6. **Intent & Orchestration (`server/voiceCommandRouter.ts`, `server/orchestrator.ts`)**
   - English, Tamil, and Tanglish parsing mapped strictly to registered tools.
   - Dedicated `system` and `terminal` orchestrator domains with permission gating, zero mutating retries, step timeouts, history, and emergency stop.
