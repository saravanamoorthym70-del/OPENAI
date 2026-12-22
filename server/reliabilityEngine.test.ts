import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import {
  ALL_FAILURE_CATEGORIES,
  ReliabilityEngine,
  buildRecoveryPlan,
  classifyFailure,
  parseReliabilityVoiceCommand,
} from "./reliabilityEngine.ts";
import { createReliabilityRouter } from "./reliabilityRouter.ts";
import { UniversalToolRegistry } from "./universalToolRegistry.ts";
import { UniversalActionEngine } from "./universalActionEngine.ts";
import { PermissionManager } from "./permissionManager.ts";
import { TerminalExecutor } from "./terminalExecutor.ts";
import { PersistentMemoryStore } from "./memoryStore.ts";
import { AuditLogger, SessionAuthManager } from "./security.ts";

function makeFixture(options?: {
  desktopImpl?: (tool: string, args: Record<string, unknown>) => Promise<{
    ok: boolean;
    executed: boolean;
    verified: boolean;
    detail: string;
    data?: unknown;
    disconnected?: boolean;
  }>;
  approvalTtlMs?: number;
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-rrs-"));
  const auditLogger = new AuditLogger({ persistPath: null });
  const permissionManager = new PermissionManager({ persistPath: null, auditLogger });
  const terminalExecutor = new TerminalExecutor({ allowedRoots: [root], permissionManager, auditLogger });
  const memoryStore = new PersistentMemoryStore({ persistPath: null });
  const registry = new UniversalToolRegistry();

  const uaeEngine = new UniversalActionEngine({
    workspaceRoot: root,
    allowedRoots: [root],
    registry,
    permissionManager,
    terminalExecutor,
    memoryStore,
    auditLogger,
    maxReadOnlyRetries: 0,
    approvalTtlMs: options?.approvalTtlMs ?? 60_000,
    executeDesktopTool: options?.desktopImpl
      ? (tool, args) => options.desktopImpl!(tool, args)
      : async (tool, args) => {
          if (tool === "create_file" && typeof args.path === "string") {
            const dest = path.join(root, path.basename(args.path));
            fs.writeFileSync(dest, String(args.content || ""), "utf8");
            return { ok: true, executed: true, verified: true, detail: `Created ${dest}`, data: { path: dest } };
          }
          return { ok: true, executed: true, verified: true, detail: `Executed ${tool}`, data: { tool, args } };
        },
    getVisualObservation: () => ({ summary: "Desktop ready.", hasFreshFrame: true, hasOcr: true, activeWindow: "Terminal" }),
  });

  const reliability = new ReliabilityEngine({
    uaeEngine,
    permissionManager,
    memoryStore,
    auditLogger,
    workspaceRoot: root,
    isLocalAgentConnected: () => true,
    getProviderHealth: () => ({
      geminiConfigured: true,
      nvidiaConfigured: false,
      ollamaReachable: false,
      omniRouteReachable: false,
    }),
    getActiveTerminalJobs: (userId) => terminalExecutor.listJobs({ userId }).active.length,
    checkYdotoolSocket: () => ({ exists: true, path: "/run/openultron-ydotoold/1000.sock" }),
    maxRecoveryAttempts: 2,
    recoveryTimeoutMs: 5000,
  });

  return {
    root,
    auditLogger,
    permissionManager,
    terminalExecutor,
    memoryStore,
    registry,
    uaeEngine,
    reliability,
    cleanup: () => {
      terminalExecutor.cancelAllForUser();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test("classifyFailure accurately detects all 14 failure categories with confidence and evidence", () => {
  const cases: Array<{ expected: (typeof ALL_FAILURE_CATEGORIES)[number]; input: Parameters<typeof classifyFailure>[0]; confidence: "confirmed" | "probable" }> = [
    { expected: "NETWORK_ERROR", input: { error: "connect ECONNREFUSED 127.0.0.1:47821" }, confidence: "confirmed" },
    { expected: "PROVIDER_UNAVAILABLE", input: { error: "Gemini rate limit exceeded", httpStatus: 429 }, confidence: "confirmed" },
    { expected: "AUTHENTICATION_ERROR", input: { error: "Invalid token supplied", httpStatus: 401 }, confidence: "confirmed" },
    { expected: "PERMISSION_DENIED", input: { error: "Level 3 restricted scope blocked", failureClass: "permission_denied", httpStatus: 403 }, confidence: "confirmed" },
    { expected: "TOOL_UNAVAILABLE", input: { error: "Local Linux agent disconnected", failureClass: "agent_disconnected" }, confidence: "confirmed" },
    { expected: "INVALID_INPUT", input: { error: "Command argument invalid", failureClass: "validation_error", httpStatus: 400 }, confidence: "confirmed" },
    { expected: "TIMEOUT", input: { error: "Operation timed out after 5000ms", failureClass: "timeout" }, confidence: "confirmed" },
    { expected: "DESKTOP_STATE_MISMATCH", input: { error: "Stale frame detected; screen hash mismatch" }, confidence: "confirmed" },
    { expected: "ELEMENT_NOT_FOUND", input: { error: "Element not found in accessibility tree" }, confidence: "probable" },
    { expected: "APPLICATION_NOT_READY", input: { error: "Application not ready, still loading window" }, confidence: "probable" },
    { expected: "FILESYSTEM_ERROR", input: { error: "ENOENT: no such file or directory" }, confidence: "confirmed" },
    { expected: "RESOURCE_EXHAUSTION", input: { error: "ENOSPC: no space left on device" }, confidence: "confirmed" },
    { expected: "VERIFICATION_FAILED", input: { verificationFailed: true }, confidence: "confirmed" },
    { expected: "UNKNOWN_ERROR", input: { error: "Something completely unexpected happened" }, confidence: "probable" },
  ];

  const seen = new Set<string>();
  for (const c of cases) {
    const diag = classifyFailure(c.input);
    assert.equal(diag.category, c.expected, `Expected ${c.expected}, got ${diag.category}`);
    assert.equal(diag.confidence, c.confidence, `Confidence mismatch for ${c.expected}`);
    if (c.input.error) {
      assert.ok(diag.evidence.length >= 1, `Missing evidence for ${c.expected}`);
    }
    seen.add(diag.category);
  }
  assert.equal(seen.size, ALL_FAILURE_CATEGORIES.length, "All 14 failure categories must be covered");
});

test("buildRecoveryPlan enforces provider failover, bounded limits, and blocks mutating auto-retries", () => {
  const failoverDiag = classifyFailure({ error: "Gemini rate limit", httpStatus: 429 });
  const readonlyPlan = buildRecoveryPlan({
    taskId: "t1",
    step: {
      id: "s1",
      toolId: "web_research",
      domain: "research",
      label: "Research",
      args: {},
      dependsOn: [],
      permissionScope: "research.web",
      permissionLevel: 1,
      requiresApproval: false,
      mutating: false,
      reversible: true,
      verificationStrategy: "output_present",
      status: "failed",
      attempts: 1,
      recoveryAttempts: [],
    },
    userId: "alice",
    diagnosis: failoverDiag,
    maxAttempts: 9,
    boundedTimeoutMs: 8000,
  });
  assert.equal(readonlyPlan.strategy, "provider_failover");
  assert.equal(readonlyPlan.canAutoExecute, true);
  assert.equal(readonlyPlan.maxAttempts, 3); // capped at <=3

  const mutatingPlan = buildRecoveryPlan({
    taskId: "t1",
    step: {
      id: "s2",
      toolId: "eng_apply_patch",
      domain: "engineering",
      label: "Patch",
      args: {},
      dependsOn: [],
      permissionScope: "engineering.write",
      permissionLevel: 2,
      requiresApproval: true,
      mutating: true,
      reversible: true,
      verificationStrategy: "backup_verified",
      status: "failed",
      attempts: 1,
      recoveryAttempts: [],
    },
    userId: "alice",
    diagnosis: classifyFailure({ error: "connect ECONNREFUSED" }),
    maxAttempts: 2,
    boundedTimeoutMs: 8000,
  });
  assert.equal(mutatingPlan.canAutoExecute, false);
});

test("executeRecovery retries eligible read-only op, blocks mutating op (409), and enforces permission denials (403)", async () => {
  let statsCalls = 0;
  const fx = makeFixture({
    desktopImpl: async (tool, args) => {
      if (tool === "get_system_stats") {
        statsCalls += 1;
        if (statsCalls === 1) {
          return { ok: false, executed: false, verified: false, detail: "Operation timed out connecting to stats endpoint" };
        }
        return { ok: true, executed: true, verified: true, detail: "Stats collected", data: { cpu: 12 } };
      }
      if (tool === "create_file" && args.path === "fail_write.txt") {
        return { ok: false, executed: false, verified: false, detail: "Operation timed out while writing file" };
      }
      return { ok: true, executed: true, verified: true, detail: `Executed ${tool}`, data: { tool, args } };
    },
  });

  try {
    // 1. Read-only transient timeout -> retry succeeds
    const roCreated = fx.uaeEngine.createTask({
      userId: "alice",
      goal: "read stats",
      autoStart: false,
      explicitSteps: [{ id: "st1", toolId: "get_system_stats", label: "Get stats", args: {} }],
    });
    assert.equal(roCreated.ok, true);
    if (roCreated.ok) {
      const failedRun = await fx.uaeEngine.runTask(roCreated.task.taskId, "alice");
      assert.equal(failedRun?.status, "failed");

      const rec = await fx.reliability.executeRecovery(roCreated.task.taskId, "alice", "st1");
      assert.equal(rec.ok, true);
      assert.equal(rec.status, 200);
      assert.equal(rec.outcome, "recovered");
    }

    // 2. Mutating operation failure -> auto retry strictly blocked (409)
    const mutCreated = fx.uaeEngine.createTask({
      userId: "alice",
      goal: "mutating failure",
      autoStart: false,
      explicitSteps: [{ id: "m1", toolId: "create_file", label: "Create failing file", args: { path: "fail_write.txt", content: "x" } }],
    });
    assert.equal(mutCreated.ok, true);
    if (mutCreated.ok) {
      const awaiting = await fx.uaeEngine.runTask(mutCreated.task.taskId, "alice");
      const approval = awaiting?.pendingApprovals[0];
      assert.ok(approval);
      fx.uaeEngine.decideApproval({ taskId: mutCreated.task.taskId, approvalId: approval.id, userId: "alice", decision: "approve", runAfterApprove: false });
      const failedMut = await fx.uaeEngine.runTask(mutCreated.task.taskId, "alice");
      assert.equal(failedMut?.status, "failed");

      const blockedRetry = await fx.reliability.executeRecovery(mutCreated.task.taskId, "alice", "m1");
      assert.equal(blockedRetry.ok, false);
      assert.equal(blockedRetry.status, 409);
      assert.equal(blockedRetry.outcome, "blocked");
    }

    // 3. Level 3 permission denial -> never bypassed + dependency propagation
    const l3Created = fx.uaeEngine.createTask({
      userId: "alice",
      goal: "blocked root shell",
      autoStart: false,
      explicitSteps: [
        {
          id: "l3_1",
          toolId: "run_terminal_command",
          label: "Root shell",
          args: { command: "bash", args: ["-c", "id"] },
          permissionScopeOverride: "system.root_shell",
        },
        {
          id: "l3_2",
          toolId: "list_processes",
          label: "Dependent step",
          args: {},
          dependsOn: ["l3_1"],
        },
      ],
    });
    assert.equal(l3Created.ok, true);
    if (l3Created.ok) {
      const l3Run = await fx.uaeEngine.runTask(l3Created.task.taskId, "alice");
      assert.equal(l3Run?.steps[0].status, "blocked");
      assert.equal(l3Run?.steps[1].status, "skipped"); // dependency propagation

      const blockedL3 = await fx.reliability.executeRecovery(l3Created.task.taskId, "alice", "l3_1");
      assert.equal(blockedL3.ok, false);
      assert.equal(blockedL3.outcome, "blocked");
    }

    // 4. Restricted permission re-check during recovery -> 403
    const origGetTask = fx.uaeEngine.getTask.bind(fx.uaeEngine);
    const permTask = fx.uaeEngine.createTask({
      userId: "alice",
      goal: "retry after revoke",
      autoStart: false,
      explicitSteps: [{ id: "pr1", toolId: "get_system_stats", label: "Get stats", args: {} }],
    });
    assert.equal(permTask.ok, true);
    if (permTask.ok) {
      const customReliability = new ReliabilityEngine({
        uaeEngine: Object.assign(Object.create(Object.getPrototypeOf(fx.uaeEngine)), fx.uaeEngine, {
          getTask: (taskId: string, userId: string) => {
            const t = origGetTask(taskId, userId);
            if (!t || taskId !== permTask.task.taskId) return t;
            t.steps[0].status = "failed";
            t.steps[0].error = "timed out waiting for response";
            t.steps[0].failureClass = "timeout";
            t.steps[0].permissionScope = "system.root_shell";
            return t;
          },
        }),
        permissionManager: fx.permissionManager,
        memoryStore: fx.memoryStore,
        auditLogger: fx.auditLogger,
        workspaceRoot: fx.root,
      });
      const denied = await customReliability.executeRecovery(permTask.task.taskId, "alice", "pr1");
      assert.equal(denied.ok, false);
      assert.equal(denied.status, 403);
      assert.equal(denied.outcome, "blocked");
    }
  } finally {
    fx.cleanup();
  }
});

test("approval expiration returns 409 and rollback verification distinguishes all states", async () => {
  const fx = makeFixture();
  try {
    // 1. Approval expiration (UAE enforces min 30s TTL; advance Date.now safely for test)
    const expFile = path.join(fx.root, "exp.txt");
    fs.writeFileSync(expFile, "v1\n", "utf8");
    const expTask = fx.uaeEngine.createTask({
      userId: "alice",
      goal: "expiring approval",
      autoStart: false,
      explicitSteps: [{ id: "e1", toolId: "eng_apply_patch", label: "Patch", args: { path: "exp.txt", content: "v2\n" } }],
    });
    assert.equal(expTask.ok, true);
    if (expTask.ok) {
      const awaiting = await fx.uaeEngine.runTask(expTask.task.taskId, "alice");
      const approval = awaiting?.pendingApprovals[0];
      assert.ok(approval);
      const realNow = Date.now;
      try {
        Date.now = () => approval.expiresAt + 1000;
        const expired = fx.uaeEngine.decideApproval({
          taskId: expTask.task.taskId,
          approvalId: approval.id,
          userId: "alice",
          decision: "approve",
        });
        assert.equal(expired.ok, false);
        assert.equal(expired.status, 409);
      } finally {
        Date.now = realNow;
      }
    }

    // 2. not_needed rollback (read-only task)
    const roTask = fx.uaeEngine.createTask({
      userId: "alice",
      goal: "ro rollback",
      autoStart: false,
      explicitSteps: [{ id: "r1", toolId: "list_processes", label: "List", args: {} }],
    });
    assert.equal(roTask.ok, true);
    if (roTask.ok) {
      await fx.uaeEngine.runTask(roTask.task.taskId, "alice");
      const rb = await fx.reliability.rollbackWithVerification(roTask.task.taskId, "alice");
      assert.equal(rb.ok, true);
      assert.equal(rb.rollbackStatus, "not_needed");
    }

    // 3. fully_rolled_back
    const fx2 = makeFixture();
    try {
      const f2 = path.join(fx2.root, "full.txt");
      fs.writeFileSync(f2, "before\n", "utf8");
      const fullTask = fx2.uaeEngine.createTask({
        userId: "alice",
        goal: "full rollback",
        autoStart: false,
        explicitSteps: [{ id: "f1", toolId: "eng_apply_patch", label: "Patch", args: { path: "full.txt", content: "after\n" } }],
      });
      assert.equal(fullTask.ok, true);
      if (fullTask.ok) {
        const aw = await fx2.uaeEngine.runTask(fullTask.task.taskId, "alice");
        fx2.uaeEngine.decideApproval({ taskId: fullTask.task.taskId, approvalId: aw!.pendingApprovals[0].id, userId: "alice", decision: "approve", runAfterApprove: false });
        await fx2.uaeEngine.runTask(fullTask.task.taskId, "alice");
        const rbFull = await fx2.reliability.rollbackWithVerification(fullTask.task.taskId, "alice");
        assert.equal(rbFull.ok, true);
        assert.equal(rbFull.rollbackStatus, "fully_rolled_back");
        assert.equal(fs.readFileSync(f2, "utf8"), "before\n");

        // 4. partially_rolled_back
        const partialRel = new ReliabilityEngine({
          uaeEngine: Object.assign(Object.create(Object.getPrototypeOf(fx2.uaeEngine)), fx2.uaeEngine, {
            rollbackTask: async () => ({
              ok: false,
              rolledBack: ["Restored full.txt"],
              errors: ["Backup bak_missing not found"],
            }),
          }),
          permissionManager: fx2.permissionManager,
          workspaceRoot: fx2.root,
        });
        const rbPartial = await partialRel.rollbackWithVerification(fullTask.task.taskId, "alice");
        assert.equal(rbPartial.ok, false);
        assert.equal(rbPartial.rollbackStatus, "partially_rolled_back");
      }

      // 5. not_reversible (created file without backup)
      const nrTask = fx2.uaeEngine.createTask({
        userId: "alice",
        goal: "non reversible",
        autoStart: false,
        explicitSteps: [{ id: "n1", toolId: "create_file", label: "Create", args: { path: "note.txt", content: "hi" } }],
      });
      assert.equal(nrTask.ok, true);
      if (nrTask.ok) {
        const aw = await fx2.uaeEngine.runTask(nrTask.task.taskId, "alice");
        fx2.uaeEngine.decideApproval({ taskId: nrTask.task.taskId, approvalId: aw!.pendingApprovals[0].id, userId: "alice", decision: "approve", runAfterApprove: false });
        await fx2.uaeEngine.runTask(nrTask.task.taskId, "alice");
        const rbNr = await fx2.reliability.rollbackWithVerification(nrTask.task.taskId, "alice");
        assert.equal(rbNr.ok, false);
        assert.equal(rbNr.rollbackStatus, "not_reversible");
      }
    } finally {
      fx2.cleanup();
    }
  } finally {
    fx.cleanup();
  }
});

test("memory isolation, secret redaction in export, and multilingual voice parsing work strictly", async () => {
  const fakeGemini = "AIzaSyFAKEKEY1234567890abcdefghij";
  const fakeNvidia = "nvapi-FAKEKEY1234567890abcdefghij";
  const fakeToken = "ULTRON_AGENT_TOKEN=super-secret-agent-tok-123";

  const fx = makeFixture({
    desktopImpl: async () => ({
      ok: false,
      executed: false,
      verified: false,
      detail: `Auth error ${fakeGemini} ${fakeNvidia} ${fakeToken}`,
    }),
  });
  try {
    const t = fx.uaeEngine.createTask({
      userId: "alice",
      goal: "leaky failure",
      autoStart: false,
      explicitSteps: [{ id: "s1", toolId: "get_system_stats", label: "Read stats", args: {} }],
    });
    assert.equal(t.ok, true);
    if (t.ok) {
      const ran = await fx.uaeEngine.runTask(t.task.taskId, "alice");
      assert.equal(ran?.status, "failed");

      // Diagnosis stored in alice's memory only
      fx.reliability.planRecoveryForTask(t.task.taskId, "alice", "s1");
      assert.ok(fx.memoryStore.search("alice", "Reliability diagnosis", 5).length >= 1);
      assert.equal(fx.memoryStore.search("bob", "Reliability diagnosis", 5).length, 0);

      // Health reports isolated per user
      const aliceHealth = fx.reliability.runDiagnostics("alice");
      const bobHealth = fx.reliability.runDiagnostics("bob");
      assert.equal(aliceHealth.queue.failedTasks, 1);
      assert.equal(bobHealth.queue.failedTasks, 0);
      assert.equal(fx.reliability.getLatestHealth("bob").queue.failedTasks, 0);
      assert.equal(fx.reliability.getLatestHealth("alice").queue.failedTasks, 1);

      // Redacted export leaks zero secrets
      const exported = JSON.stringify(fx.reliability.exportRedactedReport("alice"));
      assert.ok(!exported.includes(fakeGemini), "Gemini key leaked in export");
      assert.ok(!exported.includes(fakeNvidia), "NVIDIA key leaked in export");
      assert.ok(!exported.includes("super-secret-agent-tok-123"), "Agent token leaked in export");
    }

    // Voice commands: English, Tamil, Tanglish
    assert.deepEqual(parseReliabilityVoiceCommand("Check system health"), { kind: "health" });
    assert.deepEqual(parseReliabilityVoiceCommand("சிஸ்டம் ஹெல்த் check"), { kind: "health" });
    assert.deepEqual(parseReliabilityVoiceCommand("Why did the task fail?"), { kind: "diagnose" });
    assert.deepEqual(parseReliabilityVoiceCommand("என்ன பிரச்சனை"), { kind: "diagnose" });
    assert.deepEqual(parseReliabilityVoiceCommand("ஏன் fail ஆச்சு"), { kind: "diagnose" });
    assert.deepEqual(parseReliabilityVoiceCommand("Try recovering"), { kind: "recover" });
    assert.deepEqual(parseReliabilityVoiceCommand("மறுபடியும் try பண்ணு"), { kind: "recover" });
    assert.deepEqual(parseReliabilityVoiceCommand("Stop the current task"), { kind: "stop" });
    assert.deepEqual(parseReliabilityVoiceCommand("Undo the last reversible change"), { kind: "rollback" });
  } finally {
    fx.cleanup();
  }
});

test("RRS HTTP router enforces auth (401), cross-user isolation (404), emergency stop, and redacted export", async () => {
  const fx = makeFixture();
  const auth = new SessionAuthManager({ persistPath: null, requireAuth: true });
  const admin = await auth.setupFirstAdmin({ username: "alice", password: "StrongAlicePassword!1", displayName: "Alice" });
  await auth.createUser({ username: "bob", password: "StrongBobPassword!1", role: "user" });
  const bob = await auth.login("bob", "StrongBobPassword!1");
  const aliceId = admin.user!.userId;

  const app = express();
  app.use(express.json());
  app.use("/v1", auth.middleware);
  app.use("/v1/reliability", createReliabilityRouter({ reliability: fx.reliability, uaeEngine: fx.uaeEngine }));
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    // 1. Unauthenticated access rejected
    const unauth = await fetch(`${baseUrl}/v1/reliability/health`);
    assert.equal(unauth.status, 401);

    // 2. Alice creates a task & inspects via router
    const created = fx.uaeEngine.createTask({
      userId: aliceId,
      goal: "alice task",
      autoStart: false,
      explicitSteps: [{ id: "s1", toolId: "list_processes", label: "List", args: {} }],
    });
    assert.equal(created.ok, true);
    if (created.ok) {
      const aliceView = await fetch(`${baseUrl}/v1/reliability/tasks/${created.task.taskId}`, {
        headers: { Authorization: `Bearer ${admin.token}` },
      });
      assert.equal(aliceView.status, 200);

      // Bob cannot inspect Alice's task
      const bobView = await fetch(`${baseUrl}/v1/reliability/tasks/${created.task.taskId}`, {
        headers: { Authorization: `Bearer ${bob.token}` },
      });
      assert.equal(bobView.status, 404);

      // Bob cannot roll back Alice's task
      const bobRb = await fetch(`${baseUrl}/v1/reliability/rollback/${created.task.taskId}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bob.token}` },
      });
      assert.equal(bobRb.status, 404);

      // Voice stop works cleanly (no active running task -> honest response)
      const voiceStop = await fetch(`${baseUrl}/v1/reliability/voice`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin.token}` },
        body: JSON.stringify({ transcript: "stop current task" }),
      });
      assert.equal(voiceStop.status, 200);
      const stopJson = (await voiceStop.json()) as { matched: boolean; action: string };
      assert.equal(stopJson.matched, true);
      assert.equal(stopJson.action, "stop");
    }

    // 3. Diagnostics + Export endpoints respond with Cache-Control: no-store
    const diagRes = await fetch(`${baseUrl}/v1/reliability/diagnostics`, {
      method: "POST",
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    assert.equal(diagRes.status, 200);

    const exportRes = await fetch(`${baseUrl}/v1/reliability/export`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    assert.equal(exportRes.status, 200);
    assert.equal(exportRes.headers.get("cache-control"), "no-store");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    fx.cleanup();
  }
});
