# ULTRON — Known Limitations

This list reflects verified gaps and environment boundaries in the current codebase snapshot.

## 1. Cloud Build Environment Limitations

- Built and validated inside headless Debian 12 (bookworm) with `DISPLAY` and `WAYLAND_DISPLAY` unset.
- Absent in this container: `pipewire`, `wireplumber`, `gst-launch-1.0`, `ydotool`, `xdotool`, `dbus-send`, `gdbus`, `pyatspi`, `evdev`, `aiortc`, `livekit`, microphone, and speakers.
- All physical Ubuntu desktop, media, portal, input injection, STT, and TTS checks are **NOT TESTED** until run on the target Ubuntu 26.04 host.

## 2. Imported Repository Snapshot Gaps

- `src/ultron/server/linux_desktop_control.py` and `openultron-ydotoold.service` are absent from this imported repository snapshot. Existing protected files (`src/ultron/`, `scripts/start-ultron-linux.sh`, `local_agent/ultron_linux_agent.py`) remain unmodified.
- No live `~/.config/ultron/secrets.env` exists in the cloud container; live cloud provider completion failover cannot be verified without user-supplied API keys.

## 3. Resolved Items (Reconciled in Compatibility-Safe Pass)

- **Tool Aliases Reconciled (`server/universalToolRegistry.ts`)**: Added `TOOL_CANONICAL_ALIASES` linking 12 backward-compatible aliases to their canonical descriptors (`canonicalId` / `aliases` metadata and `resolveCanonical()`). All alias pairs now share identical domain, scope, level, mutability, and reversibility (`open_application`/`launch_app` L1, `move_mouse`/`mouse_move` L1, `read_clipboard`/`clipboard_read` L1 `mutating: false`, `run_terminal_command`/`run_command` L2 `terminal.exec`).
- **`terminal.execute_mutating` Standardized (`server/terminalExecutor.ts`)**: All 7 Level-2 mutating terminal classifications now use canonical scope `"terminal.exec"` with approval gating unchanged.
- **Active Window & Visual Observation Metadata Wired**: `VisualContextStore`, `companion.getScreenStatus()`, `server.ts`, and `uaeEngine` now forward `activeWindow`, `screenWidth`, `screenHeight`, and normalized `0..1000` coordinate bounds when supplied by live Linux agent frames, with safe defaults when absent.
- **Orchestration Boundary Unified (`server.ts`)**: `MultiAgentOrchestrator` now delegates `desktop` steps directly to the single shared `uaeEngine` (`createTask` + `runTask`), removing the parallel desktop execution path while preserving `/v1/orchestrator/run`.
- **Autonomous OS v3 Consolidation**: Added bounded 3-attempt read-only retries (zero auto-retry on mutating actions), adaptive pacing (`deliberate`/`balanced`/`high_speed` across UAE and UVIB), mid-task barge-in live steering (`barge_in_redirected`), cross-app shared memory (`visitedApps`, `crossAppMemory`), read-only `overlay` schemas (`/v1/uae/*`, `/v1/realtime/environment`), secret-redacted 200-entry action audit buffer (`GET /v1/reliability/audit`), atomic `SIGTERM`/`SIGINT` cleanup, and multilingual filler stripping (`please`, `konjam`, `machan`, `no mor qns`).

## 4. Documented Legacy Python Agent Test Finding (Protected Path Unmodified)

- **`local_agent/test_agent.py::test_autonomous_system_tools_and_controlled_command` (expected HTTP `403`, actual HTTP `200`)**:
  - **Root Cause**: `local_agent/test_agent.py` overrides `self.home_path` to an isolated temporary `/tmp/ultron-agent-test-*` directory and attempts `make_directory` at `self.state.home_dir / "src/ultron/evil"`. Because the protected `local_agent/ultron_linux_agent.py` checks protected path exclusions against the process `$HOME` (or real user home prefix) rather than `self.state.home_dir`, or evaluates relative protected-path rules against the real repo/user root instead of the test's temporary `home_dir`, `make_directory` inside `/tmp/.../src/ultron/evil` is allowed (`200`).
  - **Policy Boundary**: Per consolidation constraints, `local_agent/ultron_linux_agent.py` was **not modified** during this consolidation pass.
  - **Recommended Remediation (for host maintenance)**: In `local_agent/ultron_linux_agent.py`, normalize both the real `$HOME` and `state.home_dir` (when overridden in tests) when checking protected-path suffixes (`/src/ultron`, `.env`, `scripts/start-ultron-linux.sh`), or reject any relative path resolving under `*/src/ultron/*`.

## 5. Remaining Minor Limitations

- **Pre-existing non-blocking backend TS notices**: Unrelated legacy modules in `server.ts` contain minor existing TypeScript warnings; `frontend/tsconfig.json` (`lint_applet`) and Vite production build (`compile_applet`) pass cleanly.
- **Lockfile / Dependency Audit**: This repo uses `bun.lock` (no `package-lock.json`). Earlier `bun audit` noted indirect/low-to-moderate findings (`glob`, `minimatch`, nested `katex`). No automatic major upgrades were applied.
- **Headless Frame Metadata**: In environments without a paired Linux agent, `activeWindow`, `screenWidth`, and `screenHeight` remain `undefined` while `normalizedBounds` defaults safely to `{ minX: 0, minY: 0, maxX: 1000, maxY: 1000 }`.
