# ULTRON Autonomous Engineering System — Architecture & Data Flow

## 1. Design Principles

- **Native Python core, zero extra Python dependencies**: The entire Autonomous Engineering System lives under `src/ultron/engineering/` and runs using only the Python 3 standard library.
- **Preservation-first**: Existing `src/ultron/` modules, `src/ultron/server/linux_desktop_control.py`, `scripts/start-ultron-linux.sh`, `openultron-ydotoold.service`, and prior migration archives remain completely untouched.
- **Zero extra network ports**: When running through the Node/Express bridge (`server.ts`), `server/engineeringRouter.ts` communicates with `python3 -m ultron.engineering.worker` strictly over stdin/stdout JSON-RPC (`shell: false`). When running on the native Ubuntu Python server, `src/ultron/engineering/api.py` mounts `/v1/engineering/*` directly inside the existing FastAPI process.

## 2. Folder Structure

```text
src/ultron/engineering/
├── __init__.py             # Public package exports
├── models.py               # 13-stage workflow enum, task statuses, structured dataclasses
├── orchestrator.py         # EngineeringOrchestrator (13-stage state machine & controls)
├── repo_intelligence.py    # RepositoryIntelligenceAgent (AST/TS indexing, duplicates, gaps)
├── planning_agent.py       # PlanningAgent (NL request -> checkpointed 13-stage plan)
├── coding_agent.py         # CodingAgent (inspect-first, unified diffs, backups, rollback)
├── terminal_agent.py       # TerminalExecutionAgent (allowlisted shell=False runner)
├── testing_agent.py        # TestingAgent (unittest / node --test / vitest discovery & runner)
├── repair_agent.py         # DebuggingRepairAgent (root-cause diagnosis, safe repairs, escalation)
├── security_agent.py       # SecurityAgent (workspace boundary, symlinks, secrets, commands)
├── release_agent.py        # ReleaseAgent (additive staging, MANIFEST, SHA256SUMS, tar.gz)
├── memory.py               # EngineeringMemory (owner-only mode-0600, user-isolated store)
├── worker.py               # Stdio JSON-RPC worker for zero-port Node Express bridge
├── cli.py                  # Standalone Python CLI (`python3 -m ultron.engineering.cli`)
├── api.py                  # Optional FastAPI APIRouter factory for native Python backend
└── test_engineering.py     # Automated Python test suite

server/
├── engineeringRouter.ts    # Express `/v1/engineering/*` router -> Python stdio worker
└── engineeringRouter.test.ts

frontend/src/
├── lib/engineeringApi.ts   # Typed REST client for `/v1/engineering/*`
└── pages/
    ├── EngineeringPage.tsx       # Live Autonomous Engineering Console
    └── EngineeringPage.test.tsx
```

## 3. 13-Stage Autonomous Execution Data Flow

```text
USER REQUEST
    │  POST /v1/engineering/tasks/start (or CLI)
    ▼
TASK UNDERSTANDING          [PlanningAgent]
    │  Parses intent, required capabilities, high-risk flags
    ▼
REPOSITORY INSPECTION       [RepositoryIntelligenceAgent]
    │  Walks workspace (skipping secrets), parses Python AST & TS imports,
    │  detects duplicate modules/symbols, syntax/integration gaps, test suites
    ▼
ENGINEERING PLAN            [PlanningAgent]
    │  Builds checkpointed 13-stage step graph with dependencies & risk levels
    ▼
RISK AND PERMISSION CHECK   [SecurityAgent + CodingAgent]
    │  Captures read-only Git checkpoint + backup directory, previews diffs,
    │  pauses in AWAITING_APPROVAL for gated edits or high-risk requests
    ▼
CODE MODIFICATION           [CodingAgent]
    │  Reads existing file before edit, backs up original, writes atomically
    ▼
AUTOMATED TESTING           [TestingAgent -> TerminalExecutionAgent]
    │  Executes discovered suites with shell=False, captures stdout/stderr/exit code
    ▼
FAILURE ANALYSIS            [DebuggingRepairAgent]
    │  Maps tracebacks to workspace files & classifies error categories
    ▼
AUTOMATIC REPAIR            [DebuggingRepairAgent -> CodingAgent]
    │  Applies conservative, AST-verified safe patches within max_retries
    ▼
RETESTING                   [TestingAgent]
    │  Re-runs verification suites; loops until pass or escalates at retry limit
    ▼
SECURITY REVIEW             [SecurityAgent]
    │  Scans modified code for secrets/unsafe patterns & audits file permissions
    ▼
FINAL VERIFICATION          [EngineeringOrchestrator]
    │  Confirms test clearance, security status, and rollback metadata
    ▼
DELIVERABLE                 [ReleaseAgent + EngineeringMemory]
       Builds verified additive release archive (with approval) & saves task summary
```

## 4. API Endpoints (`/v1/engineering/*`)

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/v1/engineering/state` | Live task state, 13-stage progress, files, diffs, commands, tests, repairs, security findings, approvals |
| `GET` | `/v1/engineering/report` | Structured task report for export/audit |
| `GET` | `/v1/engineering/history` | Recent completed/cancelled/failed engineering tasks |
| `POST` | `/v1/engineering/tasks/start` | Start a new autonomous engineering workflow |
| `POST` | `/v1/engineering/tasks/pause` | Pause workflow cleanly at next checkpoint |
| `POST` | `/v1/engineering/tasks/resume` | Resume paused workflow |
| `POST` | `/v1/engineering/tasks/stop` | Emergency Stop: kill active subprocess group & cancel pending gates |
| `POST` | `/v1/engineering/approvals/:id/decide` | Approve or reject pending changes/releases |
| `POST` | `/v1/engineering/rollback` | Restore backed-up files and remove newly created files from current task |
| `GET/POST/DELETE` | `/v1/engineering/memory` | User-isolated, secret-blocking Engineering Memory CRUD |
