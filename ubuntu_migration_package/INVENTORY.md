# Ultron Ubuntu Migration Package — File Inventory

Non-destructive release package for `~/Documents/OpenUltron-Complete-Source`.
Preserves the existing Python backend (`src/ultron/`), `src/ultron/server/linux_desktop_control.py`,
and private systemd service (`openultron-ydotoold.service`).

## Categories
- `new_files/`: Safe additive files installed by `install-ultron-migration.sh` (with conflict refusal + backup).
- `reference_full_files/`: Full reference versions of existing host files for manual diff/review (never overwritten automatically).
- `patches/`: Optional unified diffs for manual review.
- `deploy/`: Container, Cloud Run, and Firebase Blueprint templates.
- Top-level scripts & docs: `install-ultron-migration.sh`, `verify-ultron-migration.sh`, `rollback-ultron-migration.sh`, `README_MIGRATION_GUIDE.md`, `DEPENDENCIES_AND_ENV.md`, `MANIFEST.txt`, `SHA256SUMS.txt`.

## Packaged Files (44 payload files + MANIFEST.txt + INVENTORY.md)

| Category | Path | Bytes |
| --- | --- | ---: |
| docs | `DEPENDENCIES_AND_ENV.md` | 3667 |
| docs | `README_MIGRATION_GUIDE.md` | 2159 |
| deploy (templates) | `deploy/Dockerfile` | 1176 |
| deploy (templates) | `deploy/cloud-run-service.yaml` | 1302 |
| deploy (templates) | `deploy/firebase-blueprint.json` | 1616 |
| scripts (installer/verify/rollback) | `install-ultron-migration.sh` | 5384 |
| new_files (additive) | `new_files/frontend/src/components/Companion/WorkspaceSuitePanel.tsx` | 37396 |
| new_files (additive) | `new_files/frontend/src/lib/workspaceApi.ts` | 7492 |
| new_files (additive) | `new_files/local_agent/README.md` | 2388 |
| new_files (additive) | `new_files/local_agent/test_agent.py` | 34503 |
| new_files (additive) | `new_files/local_agent/ultron_linux_agent.py` | 86326 |
| new_files (additive) | `new_files/scripts/start-ultron-unified.sh` | 4718 |
| new_files (additive) | `new_files/server/developerMode.test.ts` | 2911 |
| new_files (additive) | `new_files/server/developerMode.ts` | 13884 |
| new_files (additive) | `new_files/server/intentRouter.test.ts` | 6807 |
| new_files (additive) | `new_files/server/intentRouter.ts` | 21070 |
| new_files (additive) | `new_files/server/memoryStore.test.ts` | 3111 |
| new_files (additive) | `new_files/server/memoryStore.ts` | 12417 |
| new_files (additive) | `new_files/server/security.test.ts` | 3319 |
| new_files (additive) | `new_files/server/security.ts` | 14761 |
| patches (optional unified diffs) | `patches/01_local_agent_socket_relmove_pairing.patch` | 13560 |
| patches (optional unified diffs) | `patches/02_safety_gemini_gitignore.patch` | 2866 |
| patches (optional unified diffs) | `patches/03_voice_command_router.patch` | 4128 |
| patches (optional unified diffs) | `patches/04_companion_router.patch` | 10215 |
| patches (optional unified diffs) | `patches/05_server_ts_intent_routing.README.txt` | 1441 |
| patches (optional unified diffs) | `patches/05_server_ts_intent_routing.patch` | 15743 |
| patches (optional unified diffs) | `patches/06_tests.patch` | 7569 |
| reference_full_files (diff/review only) | `reference_full_files/.env.example` | 1276 |
| reference_full_files (diff/review only) | `reference_full_files/WAYLAND_VALIDATION.md` | 5984 |
| reference_full_files (diff/review only) | `reference_full_files/frontend/src/lib/api.ts` | 42482 |
| reference_full_files (diff/review only) | `reference_full_files/frontend/src/lib/companionApi.ts` | 16469 |
| reference_full_files (diff/review only) | `reference_full_files/frontend/src/pages/CompanionPage.tsx` | 62957 |
| reference_full_files (diff/review only) | `reference_full_files/package.json` | 615 |
| reference_full_files (diff/review only) | `reference_full_files/server.ts` | 76973 |
| reference_full_files (diff/review only) | `reference_full_files/server/companionRouter.ts` | 83309 |
| reference_full_files (diff/review only) | `reference_full_files/server/desktopEngine.test.ts` | 10785 |
| reference_full_files (diff/review only) | `reference_full_files/server/desktopEngine.ts` | 23505 |
| reference_full_files (diff/review only) | `reference_full_files/server/gemini.ts` | 27388 |
| reference_full_files (diff/review only) | `reference_full_files/server/safety.test.ts` | 5277 |
| reference_full_files (diff/review only) | `reference_full_files/server/safety.ts` | 34833 |
| reference_full_files (diff/review only) | `reference_full_files/server/voiceCommandRouter.test.ts` | 25044 |
| reference_full_files (diff/review only) | `reference_full_files/server/voiceCommandRouter.ts` | 18444 |
| scripts (installer/verify/rollback) | `rollback-ultron-migration.sh` | 3094 |
| scripts (installer/verify/rollback) | `verify-ultron-migration.sh` | 7684 |
