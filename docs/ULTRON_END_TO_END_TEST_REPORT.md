# ULTRON — End-to-End Test Report (Consolidated v3)

All results below are from actual executions in the headless Debian 12 (bookworm) cloud container. Physical Ubuntu 26.04 GNOME/Wayland, PipeWire, `ydotool`, AT-SPI, and live microphone/speaker checks remain **NOT TESTED** until run on the target Ubuntu 26.04 host.

## 1. Test Totals Summary (Latest Verified Run)

| Suite | Command | Pass | Fail | Skip | Notes |
| --- | --- | ---: | ---: | ---: | --- |
| Backend (`server/*.test.ts`) | `npx tsx --test server/*.test.ts` | **324** | **0** | **0** | All 30+ backend suites including `masterConsolidation.test.ts` & `e2eCommandMatrix.test.ts` (155 cases) |
| Frontend (`frontend`) | `node frontend/node_modules/vitest/vitest.mjs run --root frontend` | **191** | **0** | **0** | 39 Vitest files passed cleanly |
| Python Linux Agent | `PYTHONPATH=local_agent python3 -m unittest local_agent/test_agent.py` | **35** | **1** | **0** | 1 legacy failure (`test_autonomous_system_tools_and_controlled_command`: expected 403, got 200) — protected `local_agent/ultron_linux_agent.py` left unmodified & documented in `docs/ULTRON_KNOWN_LIMITATIONS.md` |
| Host Validation Script | `bash scripts/ultron-universal-voice-host-test.sh` | **12** | **0** | **21** | `WARNING=1` (Debian 12 vs Ubuntu 26.04); physical hardware checks marked `NOT TESTED` |

## 2. Consolidated v3 Improvements & Fixed Legacy Debt

1. **Legacy Test Alignment (No Security Relaxation)**:
   - `server/permissionsRouter.test.ts`: Aligned expectations with `PermissionManager.inspect()`, `run_terminal_command` `restricted` registry descriptor, `revokeAll()` shape, and per-action SHA-256 `approvalId` resolution with cross-user `403` isolation.
   - `server/terminalExecutor.test.ts`: Verified `node -e` remains `approval_required` (`level 2`) until explicit `decideApproval()`, while preserving timeout and `cancelAllForUser` cancellation.
   - `server/phase34.test.ts` + `server/companionRouter.ts`: Added `ULTRON_DISABLE_PERSISTED_PAIRING=1` guard in `loadPersistedPairing()` so offline tests fail deterministically (`local_agent_disconnected`) without probing stale pairing ports.
2. **Multilingual Conversational Filler & Browser Modifier Routing**:
   - `server/voiceCommandRouter.ts` & `server/intentRouter.ts`: Added `please|pls|konjam|machan|hey|ok(ay)?|hi` leading/trailing filler stripping and compound YouTube/browser modifier normalization across EN, Tamil, and Tanglish.
   - `server/intentRouter.ts`: Routed `"prepare my workspace and open VS Code"` cleanly through `mixed_task` so voice turns invoke UAE deterministic workspace prep.
3. **Bounded Retry, Adaptive Pacing, Barge-In Steering & Cross-App Memory**:
   - `server/universalActionEngine.ts`, `server/uaeRouter.ts`, `server/voiceIntelligenceBridge.ts`, `server/voiceRouter.ts`: Added `deliberate`/`balanced`/`high_speed` pacing endpoints & voice commands, mid-task barge-in cancellation (`barge_in_redirected`), max-3-attempt bounded read-only retry (strictly zero auto-retry on mutating steps), `visitedApps`/`crossAppMemory` tracking, and `SIGTERM`/`SIGINT` `stopAllUsers()` + `companion.triggerGlobalStop()`.
4. **Read-Only Visual Overlay & Redacted Action Audit**:
   - `server/uaeRouter.ts`, `server/urdieRouter.ts`: Exposed `overlay` schema (`activeWindow`, `screenResolution`, `normalizedBounds` `0..1000`, `targetBoxes`, `highlightLabels`, `pendingConfirmations`).
   - `server/reliabilityEngine.ts`, `server/reliabilityRouter.ts`, `server.ts`: Wired secret-redacted 200-entry action audit ring buffer exposed via `GET /v1/reliability/audit` with per-user isolation.

## 3. Verified Endpoint-by-Endpoint Matrix

| Endpoint | Unauthenticated | Authorized (Owner) | Cross-User | Error / Negative Guard |
| --- | --- | --- | --- | --- |
| `GET /health` | `200` (Public health) | `200` | N/A | Honest status |
| `GET /v1/system/health` | `401` | `200` | Isolated | No raw secrets |
| `GET /v1/permissions` / `POST /v1/permissions/:scope` | `401` | `200` | Isolated | Invalid scope -> `400` |
| `GET /v1/capabilities/registry` | `401` | `200` (80 tools) | N/A | Includes `level1`/`level2`/`level3` |
| `POST /api/skydive/command` | `401` | `200` | Isolated | Destructive chain gated; `javascript:` URL blocked |
| `POST /v1/voice/turn` / `GET /v1/voice/context` | `401` | `200` | `404` unknown conv | Barge-in cancels queued task (`barge_in_redirected`) |
| `POST /v1/voice/interrupt` / `/stop-all` | `401` | `200` | User-scoped | Cancels active tasks & speech |
| `GET /v1/uae/registry` | `401` | `200` (68 canonical, 12 alias) | N/A | 53 L1, 27 L2, 0 L3 |
| `GET / POST /v1/uae/pacing` | `401` | `200` | User-scoped | Invalid values normalized/checked |
| `POST /v1/uae/plan` / `POST /v1/uae/tasks` | `401` | `200` / `201` | User-scoped | Disconnected agent -> `agent_disconnected` |
| `GET /v1/uae/context` / `/tasks/:taskId` | `401` | `200` (with `overlay`) | `404` | Bounded `0..1000` coords |
| `POST /v1/uae/tasks/:taskId/approvals/:id/decide` | `401` | `200` | `404` | Replay -> `409` |
| `GET /v1/approvals/pending` / `POST /v1/approvals/:id/*` | `401` | `200` | `404` | Replay -> `409` |
| `POST /v1/orchestrator/run` | `401` | `200` (delegates desktop->UAE) | User-scoped | Empty request -> `400` |
| `GET /v1/reliability/health`, `/audit`, `/export`, `POST /diagnostics` | `401` | `200` (`redacted: true`) | Strictly filtered | Secrets redacted (`sk-...`, `Bearer ...`) |
| `GET /v1/readiness/report` / `POST /v1/readiness/evaluate` | `401` | `200` | User-scoped | Honest container diagnostics |
| `GET /v1/companion/status` | `401` | `200` | N/A | Reports honest agent connectivity |
| `GET /v1/engineering/intelligence` | `401` | `200` | User-scoped | Workspace-confined inspection |
| `GET /v1/realtime/environment` / `/sessions/*` | `401` | `200` / `201` | `404` | Out-of-bounds/blocked verbs -> `400`/`403` |
| `GET /v1/ultron/presence` / `POST /v1/ultron/sentinel` | `401` | `200` | User-scoped | Sentinel look isolated per user |

## 4. Checks Not Executed Here

- Physical Ubuntu 26.04 GNOME/Wayland Portal screen capture, `ydotool` HID input, live PulseAudio/PipeWire mic STT & speaker TTS barge-in, and cloud provider live completions (no secrets in container).
