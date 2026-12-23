# ULTRON — End-to-End Test Report

All results below are from actual executions in the headless Debian 12 (bookworm) cloud container. Physical Ubuntu 26.04 GNOME/Wayland, PipeWire, `ydotool`, AT-SPI, and live microphone/speaker checks were **not** executed in this container.

## 1. Real Bug Found and Fixed During Verification

- **Symptom**: `server/prhvIntegration.test.ts` Scenario D (`run_terminal_command` with `ls -la`) failed with `Approval required for scope "terminal.inspect".` even after UAE approved `terminal.exec`.
- **Root Cause**: `server/terminalExecutor.ts` classified 6 Level-1 read-only commands with scope `"terminal.inspect"`, which does not exist in `server/permissionManager.ts` (`PERMISSION_SCOPES` defines `"terminal.read"` for Level 1 and `"terminal.exec"` for Level 2). Because `PermissionManager` fails closed on unknown scopes, read-only terminal execution was blocked.
- **Fix**: Updated the 6 read-only scope strings in `server/terminalExecutor.ts` from `"terminal.inspect"` to canonical `"terminal.read"`. Mutating commands (`"terminal.execute_mutating"`) remain strictly Level 2 requiring explicit approval.
- **Result**: `server/prhvIntegration.test.ts` and `server/permissionManager.test.ts` now pass **14/14**.

## 2. Backend Automated Test Suites (`npx tsx --test`)

Final full run is recorded after documentation creation in the completion summary. Pre-doc verified runs:

| Suite | Coverage | Status |
| --- | --- | --- |
| `server/universalVoiceIntegration.test.ts` | Auth gating (401), 80-tool `/v1/uae/registry`, hardened approval 404/ownership, EN/Tamil/Tanglish voice routing + cross-user context isolation, RRS/PRHV honest diagnostics, `/v1/voice/stop-all` | **6/6 PASS** |
| `server/prhvIntegration.test.ts` | Scenarios A–J (mocked desktop/browser/vision/failover, real tmpdir FS, real local argv exec, stop/emergency stop, PRHV API) | **10/10 PASS** |
| `server/permissionManager.test.ts` | L1/L2/L3 enforcement, per-user isolation, shell bypass blocks, audit secret redaction | **4/4 PASS** |
| Regression batch (13 suites total) | `uvib`, `universalActionEngine`, `reliabilityEngine`, `urdieEngine`, `aeiEngine`, `sentinel`, `security`, `safety`, `intentRouter`, `voiceCommandRouter` + above 3 | **82/82 PASS** (11,836 ms, 0 fail, 0 skipped) |

## 3. Frontend Automated Tests (`vitest`)

Executed via `node frontend/node_modules/vitest/vitest.mjs run --root frontend`:

- `src/lib/uvibApi.test.ts` — 1/1 PASS
- `src/lib/uaeApi.test.ts` — 2/2 PASS
- `src/lib/reliabilityApi.test.ts` — 2/2 PASS
- `src/lib/readinessApi.test.ts` — 2/2 PASS
- `src/pages/CompanionPage.test.tsx` — 2/2 PASS
- `src/pages/EngineeringPage.test.tsx` — 2/2 PASS
- **Total**: **6 files, 11/11 tests PASS** (2.81s)

## 4. Host Validation Script (Read-Only Mode in Cloud Container)

Command: `bash scripts/ultron-universal-voice-host-test.sh`

- Syntax check (`bash -n`): PASS
- Execution result: **PASS=12, FAIL=0, WARNING=1 (Debian 12 vs Ubuntu), NOT TESTED=21**
- All unauthenticated API checks (`/v1/voice/context`, `/v1/uae/registry`, `/v1/reliability/health`, `/v1/readiness/report`, `/v1/realtime/environment`, `/v1/engineering/intelligence`) returned HTTP **401**.
- All Ubuntu/Wayland/audio/`ydotool`/AT-SPI/local-agent/STT/TTS/portal/HID/emergency-stop physical checks honestly reported **NOT TESTED**.

## 5. Tests Not Executed Here

- Physical Ubuntu 26.04 GNOME/Wayland live screen capture via XDG Desktop Portal.
- `ydotool` pointer/keyboard/scroll/drag injection via `openultron-ydotoold.service`.
- Physical microphone STT and speaker TTS barge-in interruption in EN/Tamil/Tanglish.
- Live cloud AI completions requiring external user-owned API keys in `~/.config/ultron/secrets.env`.
