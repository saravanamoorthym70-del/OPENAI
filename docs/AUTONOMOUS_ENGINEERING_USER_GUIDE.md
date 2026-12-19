# ULTRON Autonomous Engineering System — User Guide

## 1. Opening the Autonomous Engineering Console

1. Launch ULTRON using your normal Ubuntu launcher or `npm run dev`.
2. In the left sidebar, click **Engineering** (route `/engineering`).
3. You will see the live **Engineering Console** connected directly to `src/ultron/engineering/orchestrator.py`.

## 2. Running an Autonomous Engineering Task

### From the Web/Desktop UI

1. Enter an objective in **Autonomous Engineering Objective**, for example:
   > `ULTRON, inspect this project, find all problems, fix them, test everything and prepare a release`
2. Choose whether to run automated tests, include the frontend Vitest suite, or auto-approve safe workspace gates (leave auto-approve **unchecked** when you want to inspect unified diffs before any edit or release).
3. Click **Start Task**.
4. Track live progress across the **13-Stage Execution Pipeline** and switch tabs to inspect:
   - **Plan & Checkpoints**: Step graph, dependencies, risk levels, and Git checkpoint metadata.
   - **Files & Diffs**: Every inspected file and every modified file with unified diffs and backup status.
   - **Commands & Tests**: Exact commands executed, exit codes, durations, error categories, and structured test results.
   - **Repairs & Security**: Automatic repair attempts, retry counter, honest escalations, and security audit findings.
   - **Deliverables & Report**: Generated release archives with SHA-256 checksums and task history.
   - **Engineering Memory**: Search, add, delete, or clear user-isolated architectural decisions and notes.

### Live Operator Controls

- **Pause / Resume**: Cleanly pauses or resumes the orchestrator between checkpoints.
- **Stop Immediately**: Emergency Stop — terminates any running test/verification subprocess immediately and cancels pending approval gates.
- **Approve Changes / Reject Changes**: Approves or rejects pending unified diffs or release packaging requests when the orchestrator is in `awaiting_approval`.
- **Rollback**: Restores all backed-up files and removes newly created files from the current task.

## 3. Running from the Ubuntu Terminal (Python CLI)

You can run the exact same orchestrator natively on Ubuntu without opening a browser:

```bash
cd ~/Documents/OpenUltron-Complete-Source
PYTHONPATH=src python3 -m ultron.engineering.cli \
  "ULTRON, inspect this project, find all problems, fix them, test everything and prepare a release" \
  --workspace ~/Documents/OpenUltron-Complete-Source \
  --json
```

## 4. What Requires Explicit Approval

ULTRON will automatically pause and ask for approval before:
- Applying workspace file edits (unless `--auto-approve` / UI auto-approve is explicitly selected)
- Generating release packages
- Any high-risk request mentioning deletions, overwrites, system configuration, credentials, or deployment

Protected native Ubuntu files (`src/ultron/server/linux_desktop_control.py`, `scripts/start-ultron-linux.sh`, `openultron-ydotoold.service`) are never overwritten automatically.
