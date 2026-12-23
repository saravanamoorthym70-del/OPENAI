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

## 4. Remaining Minor Limitations

- **Pre-existing non-blocking backend TS notices**: Unrelated legacy modules in `server.ts` contain minor existing TypeScript warnings; `frontend/tsconfig.json` (`lint_applet`) and Vite production build (`compile_applet`) pass cleanly.
- **Lockfile / Dependency Audit**: This repo uses `bun.lock` (no `package-lock.json`). Earlier `bun audit` noted indirect/low-to-moderate findings (`glob`, `minimatch`, nested `katex`). No automatic major upgrades were applied.
- **Headless Frame Metadata**: In environments without a paired Linux agent, `activeWindow`, `screenWidth`, and `screenHeight` remain `undefined` while `normalizedBounds` defaults safely to `{ minX: 0, minY: 0, maxX: 1000, maxY: 1000 }`.
