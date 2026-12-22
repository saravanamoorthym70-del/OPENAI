# ULTRON Known Limitations & Architectural Gaps (PRHV)

1. **No Physical Desktop / Audio Hardware in Cloud Container**:
   - GNOME Wayland, `openultron-ydotoold.service`, `/run/openultron-ydotoold/1000.sock`, `127.0.0.1:47821`, PipeWire/PulseAudio, and physical microphones do not exist in the build container. All hardware checks remain `NOT TESTED` until executed on the Dell Latitude 5520.
2. **Voice / Companion Multi-Step Delegation Gap**:
   - Single-step voice commands work across `/v1/companion`, `/v1/uae/voice`, and `/v1/reliability/voice`, but multi-step natural language goals sent to `/v1/companion` are not automatically delegated to `/v1/uae`, and RRS voice commands are not yet unified inside `server/voiceCommandRouter.ts`.
3. **Orchestrator / UAE Overlap**:
   - `server/orchestrator.ts` (`MultiAgentOrchestrator`) and `server/universalActionEngine.ts` (`UniversalActionEngine`) both coordinate multi-step tasks. Both are preserved to avoid regressions; future cleanup can unify Orchestrator onto UAE.
4. **Static Provider Booleans in `ReliabilityEngine`**:
   - In `server.ts`, `reliabilityEngine.getProviderHealth` reports live config flags for Gemini and NVIDIA while keeping static `false` defaults for `ollamaReachable`/`omniRouteReachable`; `ReadinessEngine` (`/v1/readiness/providers`) performs the actual non-destructive Ollama/OmniRoute HTTP probes on demand.
5. **Quota-Preserving Cloud AI Probes**:
   - `ReadinessEngine` checks key configuration for Gemini and NVIDIA without issuing completion requests, so real API connectivity, 429 rate-limit behavior, and latency under load require live host verification.
6. **Non-Backup File Creation Rollback**:
   - `create_file` actions without prior `eng_backup` checkpoints are classified honestly by RRS as `not_reversible` and require manual review rather than silent `rm` deletion.
