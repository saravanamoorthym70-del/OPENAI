# ULTRON Autonomous Linux Control — Additive Migration Package

Adds:
1. Centralized 3-level Permission Manager (`server/permissionManager.ts`) with runtime grants, revoke, revoke-all, inspection, and redacted audit history.
2. Controlled argv-based Terminal Execution Engine (`server/terminalExecutor.ts`) with `shell=False`, command/arg validation, cwd confinement, secret redaction, timeout, and process-group cancellation.
3. System & File Tools (`server/systemTools.ts` + `local_agent/ultron_linux_agent.py`): `list_directory`, `search_files`, `copy_file`, `make_directory`, `list_processes`, `list_services`, `get_installed_apps`.
4. Authenticated & isolated API endpoints (`server/permissionsRouter.ts`): `/v1/permissions`, `/v1/permissions/grant`, `/v1/permissions/revoke`, `/v1/permissions/revoke-all`, `/v1/capabilities/registry`, `/v1/terminal/*`, `/v1/system/tools/*`.

Protected files (`src/ultron/`, `scripts/start-ultron-linux.sh`, `openultron-ydotoold.service`, `.env`, `~/.config/ultron/secrets.env`) are strictly excluded.
