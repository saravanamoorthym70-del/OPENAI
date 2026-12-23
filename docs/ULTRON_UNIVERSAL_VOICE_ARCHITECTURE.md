# ULTRON — Universal Voice OS Architecture

This document describes the integrated architecture implemented in `server.ts` using **single shared runtime instances**—with no duplicate orchestrators, registries, or permission stores.

## 1. Single Universal Voice Entry Point

All voice and companion turns route through **one** `VoiceIntelligenceBridge` (UVIB) instance wired into both HTTP (`/v1/voice/*`) and the Companion runtime (`companion.setVoiceBridge(voiceBridge)`):

```
Voice / Text Turn
   │
   ▼
UVIB (/v1/voice/turn, Companion chat/voice-command)
   ├── Language & Intent Classification (EN / Tamil / Tanglish via intentRouter.ts)
   ├── Voice Follow-Up & Approval Interception (voiceCommandRouter.ts)
   ├── Duplicate Transcript Suppression (4s window) & Interrupted Mutation Guard (60s window)
   ├── Ordinary Conversation ──► companion.streamConversation (Gemini -> NVIDIA NIM -> OmniRoute -> Ollama)
   ├── Reliability Voice Commands ──► ReliabilityEngine (/v1/reliability/*)
   ├── Multi-Step / Tool Actions ──► UniversalActionEngine (/v1/uae/*)
   └── Emergency Stop / Interrupt ──► UAE.stopAll + TerminalExecutor.cancelAllForUser + companion.triggerGlobalStop
```

## 2. Shared Runtime Graph in `server.ts`

Each subsystem is instantiated **once** during server bootstrap and shared across routers:

| Subsystem | Module | Mounted Prefix | Shared Dependencies |
| --- | --- | --- | --- |
| Auth & Audit | `server/security.ts` | `/v1/*` middleware | `SessionAuthManager`, `AuditLogger` |
| Memory | `server/memoryStore.ts` | `/v1/memory/*` | User- & project-isolated `PersistentMemoryStore` |
| Permissions | `server/permissionManager.ts` | `/v1/permissions/*`, `/v1/capabilities/registry` | Single `PermissionManager` (fixed `resolveUserId` -> `getUserId`) |
| Tool Registry | `server/universalToolRegistry.ts` | Exposed via `/v1/uae/registry` | 80 total tools (68 canonical, 12 backward-compatible aliases) across 10 domains (53 L1, 27 L2, 0 L3) |
| Terminal Executor | `server/terminalExecutor.ts` | Internal to UAE | `shell=False` argv execution, workspace confinement, canonical `terminal.read` (L1) / `terminal.exec` (L2) |
| UAE | `server/universalActionEngine.ts`, `server/uaeRouter.ts` | `/v1/uae` | Single execution path for multi-step desktop tasks; receives `activeWindow`, `screenWidth`, `screenHeight`, and `normalizedBounds` (`0..1000`) from `companion.getScreenStatus()` |
| MultiAgentOrchestrator | `server/orchestrator.ts` | `/v1/orchestrator/run` | Coordinates read/context steps; delegates `desktop` steps directly to shared `uaeEngine` (`createTask` + `runTask`) so no duplicate desktop path exists |
| RRS | `server/reliabilityEngine.ts`, `server/reliabilityRouter.ts` | `/v1/reliability` | Reads `uaeEngine`, `readinessEngine.getLastProviderDiagnostics()`, `checkYdotoolSocket()` |
| PRHV | `server/readinessEngine.ts`, `server/readinessRouter.ts` | `/v1/readiness` | Honest cloud-container vs Ubuntu host readiness reporting |
| UVIB | `server/voiceIntelligenceBridge.ts`, `server/voiceRouter.ts` | `/v1/voice` | Connected to Companion via `companion.setVoiceBridge(voiceBridge)` |
| URDIE | `server/urdieEngine.ts`, `server/urdieRouter.ts` | `/v1/realtime` | `onEmergencyStop` halts UAE tasks, terminal jobs, and Companion streams |
| AEI | `server/aeiEngine.ts`, `server/engineeringRouter.ts` | `/v1/engineering` | Reuses `auditLogger`, `memoryStore`, `WORKSPACE_ROOT` |
| Legacy Approvals | `server.ts` (`/v1/approvals/*`) | `/v1/approvals` | Hardened to validate real user-owned UAE and legacy pending approval IDs (404 on missing/cross-user) |

### Orchestration Boundary (`MultiAgentOrchestrator` vs `UniversalActionEngine`)

- **`UniversalActionEngine` (UAE)** is the sole executor for multi-step desktop, filesystem, terminal, and approval-gated tasks. It enforces `PermissionManager` checks, L2 approval gates, pre/post visual observation (`activeWindow`, `screenResolution`, `normalizedBounds`), verification, and rollback.
- **`MultiAgentOrchestrator`** (`/v1/orchestrator/run`) acts strictly as a lightweight deterministic coordinator for legacy callers: read-only/context domains (`vision`, `research`, `engineering`, `security`, `memory`) run directly against shared services, while `desktop` steps delegate to `uaeEngine.createTask` + `uaeEngine.runTask` and honor abort signals via `uaeEngine.stopTask`. Approval-required UAE tasks map cleanly to `status: 'blocked'` rather than bypassing approvals.

## 3. Emergency Stop Propagation

A stop command from **any** entry point propagates across all active execution layers:

1. `POST /v1/voice/stop-all` -> `voiceBridge.interruptActive({ stopAll: true })` -> `uaeEngine.stopAll(userId)` + `terminalExecutor.cancelAllForUser(userId)` + `companion.triggerGlobalStop(reason)`.
2. `POST /v1/realtime/...` emergency stop -> `urdieRuntime` `onEmergencyStop` -> `uaeEngine.stopAll(userId)` + `terminalExecutor.cancelAllForUser(userId)` + `companion.triggerGlobalStop(reason)`.
3. Process shutdown (`SIGTERM` / `SIGINT`) -> closes engineering bridge and calls `terminalExecutor.cancelAllForUser()`.

## 4. Provider Routing

Ordinary conversational voice turns reuse `companion.streamConversation` directly, keeping one unified provider chain without duplicating API clients:

- **Primary**: Gemini (when configured)
- **Fallback**: NVIDIA NIM (dual-key failover when configured)
- **Optional Local**: OmniRoute / Ollama (when reachable)
- **Offline / Unconfigured**: Returns an explicit unconfigured notice without fabricating completions.

## 5. Companion & Frontend Integration

Existing frontend API clients (`uvibApi.ts`, `uaeApi.ts`, `reliabilityApi.ts`, `readinessApi.ts`, `urdieApi.ts`) now talk to live mounted backend routes (`/v1/voice`, `/v1/uae`, `/v1/reliability`, `/v1/readiness`, `/v1/realtime`) instead of hitting the `/v1` HTTP 501 fallback.

## 6. Cloud Container vs Ubuntu Host Boundary

The cloud build container runs headless Debian 12 without Wayland, PipeWire, `ydotool`, AT-SPI, microphone, or speaker hardware. The architecture routes local desktop/media calls cleanly through the paired Python Linux agent (`127.0.0.1:47821`) and reports disconnected/untested states honestly whenever the host agent or display server is absent.
