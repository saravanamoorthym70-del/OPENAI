# ULTRON Autonomous Engineering System — Security Report

## 1. Security Architecture & Threat Model

Autonomous engineering agents read source code, write patches, and run local verification commands. The primary risks are:

1. **Workspace escape & symlink traversal** reading or modifying files outside the project directory.
2. **Credential & secret exposure** via `.env` files, private keys, pairing tokens, logs, or persisted memory.
3. **Command injection & destructive host execution** via shell metacharacters, `rm -rf`, `sudo`, or `git reset --hard`.
4. **Overwriting protected native Ubuntu ULTRON files** (`linux_desktop_control.py`, `start-ultron-linux.sh`, `openultron-ydotoold.service`).
5. **Cross-user memory leakage** or world-readable state files.
6. **Runaway loops or unapproved releases**.

## 2. Implemented & Verified Controls

| Threat Area | Implemented Control | Location |
|---|---|---|
| Workspace Boundary & Symlinks | `SecurityAgent.validate_path()` resolves target and walks ancestors checking `is_symlink()` and `Path.relative_to(workspace_root)` before any read, write, delete, or command `cwd`. | `src/ultron/engineering/security_agent.py` |
| Protected Ubuntu Files | Explicit blocklist refuses automatic writes/deletes to `src/ultron/server/linux_desktop_control.py`, `scripts/start-ultron-linux.sh`, `openultron-ydotoold.service`, and existing release archives. | `src/ultron/engineering/security_agent.py`, `release_agent.py` |
| Secret Files & Content Scanning | Blocks reads/writes to `.env*` (except `.env.example`), `*.pem`, `*.key`, `agent-pairing.json`, `.ssh/`, `.gnupg/`, `.aws/`. Scans code, memory entries, and redacts command outputs/logs against API keys, tokens, and private key headers. | `src/ultron/engineering/security_agent.py`, `coding_agent.py`, `memory.py` |
| Shell Injection & Command Allowlist | `TerminalExecutionAgent` executes strictly via `subprocess.Popen(argv, shell=False, start_new_session=True)` with allowlisted binaries (`python3`, `node`, `npm`, `git` read-only subcommands, `pytest`, `vitest`, `tsc`, `eslint`, `tar`, `sha256sum`). Rejects `sh`/`bash`, `rm`, `sudo`, `git reset`, `python -c`, `node -e`, `npm install/publish`, and shell metacharacters. | `src/ultron/engineering/security_agent.py`, `terminal_agent.py` |
| Atomic Backups & Rollback | `CodingAgent` inspects files before editing, generates unified diffs, copies originals into a `0700` timestamped backup directory, writes atomically via temp file + `os.replace`, and supports one-click exact rollback. | `src/ultron/engineering/coding_agent.py` |
| Non-Destructive Git Checkpoints | Captures read-only `git rev-parse` / `git status --short` metadata; destructive git subcommands (`reset`, `clean`, `push`, `rebase`, `checkout`, `restore`) are blocked. | `src/ultron/engineering/coding_agent.py`, `security_agent.py` |
| Explicit Approval Gates | Pauses in `AWAITING_APPROVAL` with unified diff preview before applying workspace edits (unless explicitly opted in), high-risk operations, or release packaging. | `src/ultron/engineering/orchestrator.py` |
| Emergency Stop & Timeouts | `stop_immediately()` sets cancellation flags, rejects pending gates, and sends `SIGTERM` (followed by `SIGKILL` fallback) to the active child process group. Every command enforces a bounded timeout and output cap. | `src/ultron/engineering/terminal_agent.py`, `orchestrator.py` |
| Engineering Memory Privacy | Stored in owner-only `0700` directory and `0600` file, refusing symlinks, strictly partitioned by `user_id` + `project_id`, with secret rejection before persistence. | `src/ultron/engineering/memory.py` |
| Additional Server Hardening | Removed shared global `memoryEntries` array from `server.ts` so upload ingest writes into user-isolated `memoryStore`; fixed client disconnect abort handling on `/v1/ultron/voice` (`res.on('close')`). | `server.ts` |

## 3. Remaining Host Boundaries & Operational Recommendations

- **User-level process isolation**: On Ubuntu, ULTRON runs under your user account. Always point `ULTRON_ENGINEERING_WORKSPACE` at a dedicated project checkout (such as `~/Documents/OpenUltron-Complete-Source`), never at `$HOME` or `/`.
- **Server-side API keys**: Keep `GEMINI_API_KEY` only in the server process environment; never commit `.env` files into the repository.
- **Unverified hardware boundaries**: Physical GNOME Wayland desktop automation (`ydotool`, screen capture, microphone/speaker voice I/O) and live Gemini API responses require verification on your actual Ubuntu 26.04.1 LTS machine with a real `GEMINI_API_KEY`.
