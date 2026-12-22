# Universal Action Engine (UAE) Architecture

1. **UniversalToolRegistry** (`server/universalToolRegistry.ts`): Discovers existing browser, desktop, filesystem, terminal, app, system, vision, engineering, memory, and research tools without duplication. Blocks unregistered capabilities.
2. **UniversalActionEngine** (`server/universalActionEngine.ts`): Decomposes natural-language goals into cycle-free DAGs, schedules independent read-only steps safely in parallel, runs mutating steps sequentially, enforces Level 1/2/3 via `PermissionManager`, verifies actual outputs, handles bounded read-only retries, never auto-retries mutations, supports pause/resume/stop/emergency-stop/rollback, deduplicates voice transcripts, and stores user-isolated task summaries in `PersistentMemoryStore`.
3. **UAE API** (`server/uaeRouter.ts`): Mounted at `/v1/uae/*` behind session auth and rate limiting.
4. **Universal Action Center** (`frontend/src/pages/UniversalActionCenterPage.tsx`): Live UI at `/action-center` wired directly to `/v1/uae/*`.
