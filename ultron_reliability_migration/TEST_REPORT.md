# RRS Automated Test Report (Cloud Container)

- Backend (`npx tsx --test`): **39/39 passed, 0 failed**
  - `server/reliabilityEngine.test.ts` (all 14 failure categories, failover, read-only retry, mutating block 409, L3/permission denial 403, approval expiry 409, rollback states, user isolation, secret redaction, multilingual voice, HTTP auth 401 & cross-user 404)
  - `server/universalActionEngine.test.ts`
  - `server/autonomousControlIntegration.test.ts`
  - `server/permissionsRouter.test.ts`
  - `server/permissionManager.test.ts`
  - `server/terminalExecutor.test.ts`
  - `server/systemTools.test.ts`
  - `server/intentRouter.test.ts`
  - `server/desktopEngine.test.ts`
- Frontend (`npm --prefix frontend run test -- --run`): **7/7 passed, 0 failed** (`reliabilityApi.test.ts`, `uaeApi.test.ts`, `systemControlApi.test.ts`)
- Build (`compile_applet`): **Succeeded**
- Typecheck / Lint (`lint_applet` / `tsc --noEmit`): **Succeeded**
- Ubuntu host validation (Wayland, ydotool, live local agent, audio/mic, live AI failover): **PENDING** (see `HOST_RELIABILITY_VALIDATION.md`)
