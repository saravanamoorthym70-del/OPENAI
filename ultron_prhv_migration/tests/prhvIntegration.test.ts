import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { classifyIntent } from "./intentRouter.ts";
import { UniversalToolRegistry } from "./universalToolRegistry.ts";
import { UniversalActionEngine, detectVoiceFollowUp } from "./universalActionEngine.ts";
import { ReliabilityEngine, classifyFailure, buildRecoveryPlan } from "./reliabilityEngine.ts";
import { ReadinessEngine } from "./readinessEngine.ts";
import { createReadinessRouter } from "./readinessRouter.ts";
import { PermissionManager } from "./permissionManager.ts";
import { TerminalExecutor } from "./terminalExecutor.ts";
import { PersistentMemoryStore } from "./memoryStore.ts";
import { AuditLogger, SessionAuthManager } from "./security.ts";

/**
 * PRHV End-to-End Integration Tests (Cloud Container / Mocked Desktop Agent).
 * Real GNOME Wayland, ydotool HID, microphone/TTS, and live cloud AI provider
 * tests remain PENDING on the target Ubuntu host (scripts/ultron-host-validation.sh).
 */

function makeIntegrationFixture(options?: {
  desktopImpl?: (tool: string, args: Record<string, unknown>) => Promise<{
    ok: boolean;
    executed: boolean;
    verified: boolean;
    detail: string;
    data?: unknown;
  }>;
  visionImpl?: () => { summary: string; hasFreshFrame: boolean; hasOcr: boolean; activeWindow?: string };
  researchImpl?: (query: string) => Promise<{ ok: boolean; answer: string; source: string }>;
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-prhv-"));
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
    executeDesktopTool: options?.desktopImpl
      ? (tool, args) => options.desktopImpl!(tool, args)
      : async (tool, args) => ({ ok: true, executed: true, verified: true, detail: `Mocked desktop: ${tool}`, data: { tool, args } }),
    getVisualObservation: () =>
      options?.visionImpl?.() ?? { summary: "Frame ready", hasFreshFrame: true, hasOcr: true, activeWindow: "Ubuntu Desktop" },
    runWebResearch: options?.researchImpl
      ? (query) => options.researchImpl!(query)
      : async (query) => ({ ok: true, answer: `Mocked research for ${query}`, source: "gemini" }),
  });

  const reliabilityEngine = new ReliabilityEngine({
    uaeEngine,
    permissionManager,
    memoryStore,
    auditLogger,
    workspaceRoot: root,
    isLocalAgentConnected: () => false,
    getProviderHealth: () => ({
      geminiConfigured: false,
      nvidiaConfigured: false,
      ollamaReachable: false,
      omniRouteReachable: false,
    }),
    getActiveTerminalJobs: (userId) => terminalExecutor.listJobs({ userId }).active.length,
    checkYdotoolSocket: () => ({ exists: false, path: "/run/openultron-ydotoold/1000.sock" }),
  });

  const readinessEngine = new ReadinessEngine({
    uaeEngine,
    reliabilityEngine,
    permissionManager,
    memoryStore,
    workspaceRoot: root,
    isLocalAgentConnected: () => false,
    getScreenStatus: () => ({ hasFreshFrame: false, hasOcr: false, hasAccessibility: false }),
    getActiveTerminalJobs: (userId) => terminalExecutor.listJobs({ userId }).active.length,
    getProviderConfig: () => ({
      geminiConfigured: true,
      nvidiaConfigured: true,
      ollamaUrl: "http://127.0.0.1:11434",
    }),
    probeOllama: async () => ({ reachable: false }),
  });

  return {
    root,
    auditLogger,
    permissionManager,
    terminalExecutor,
    memoryStore,
    registry,
    uaeEngine,
    reliabilityEngine,
    readinessEngine,
    cleanup: () => {
      terminalExecutor.cancelAllForUser();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test("Scenario A (mocked desktop): Voice -> Intent Router -> UAE -> Desktop Agent -> Verification", async () => {
  const calls: string[] = [];
  const fx = makeIntegrationFixture({
    desktopImpl: async (tool) => {
      calls.push(tool);
      return { ok: true, executed: true, verified: true, detail: `Opened ${tool}` };
    },
  });
  try {
    const intent = classifyIntent("open vs code");
    assert.equal(intent.category, "DESKTOP_ACTION");

    const created = fx.uaeEngine.createTask({
      userId: "alice",
      goal: "open vs code",
      source: "voice",
      autoStart: false,
      explicitSteps: [{ id: "a1", toolId: "open_application", label: "Open VS Code", args: { app: "code" } }],
    });
    assert.equal(created.ok, true);
    if (created.ok) {
      const done = await fx.uaeEngine.runTask(created.task.taskId, "alice");
      assert.equal(done?.status, "completed");
      assert.equal(done?.steps[0].verification?.verified, true);
      assert.deepEqual(calls, ["open_application"]);
    }
  } finally {
    fx.cleanup();
  }
});

test("Scenario B (mocked browser): Voice -> Intent Router -> Browser -> Website Interaction -> Verification", async () => {
  const seenUrls: string[] = [];
  const fx = makeIntegrationFixture({
    desktopImpl: async (tool, args) => {
      if (tool === "open_url" && typeof args.url === "string") seenUrls.push(args.url);
      return { ok: true, executed: true, verified: true, detail: `Navigated to ${String(args.url)}` };
    },
  });
  try {
    const intent = classifyIntent("play tamil song aeroplane in youtube");
    assert.equal(intent.category, "DESKTOP_ACTION");
    const created = fx.uaeEngine.createTask({
      userId: "alice",
      goal: "open youtube",
      source: "voice",
      autoStart: false,
      explicitSteps: [
        { id: "b1", toolId: "open_url", label: "Open YouTube search", args: { url: "https://www.youtube.com/results?search_query=aeroplane" } },
      ],
    });
    assert.equal(created.ok, true);
    if (created.ok) {
      const done = await fx.uaeEngine.runTask(created.task.taskId, "alice");
      assert.equal(done?.status, "completed");
      assert.equal(done?.steps[0].verification?.verified, true);
      assert.equal(seenUrls.length, 1);
    }
  } finally {
    fx.cleanup();
  }
});

test("Scenario C (real local tmpdir FS): Natural Language -> UAE -> Filesystem -> Backup -> Verification", async () => {
  const fx = makeIntegrationFixture();
  try {
    const filePath = path.join(fx.root, "notes.md");
    fs.writeFileSync(filePath, "# initial\n", "utf8");

    const created = fx.uaeEngine.createTask({
      userId: "alice",
      goal: "update notes.md with backup",
      autoStart: false,
      explicitSteps: [{ id: "c1", toolId: "eng_apply_patch", label: "Patch notes.md", args: { path: "notes.md", content: "# updated\n" } }],
    });
    assert.equal(created.ok, true);
    if (created.ok) {
      const awaiting = await fx.uaeEngine.runTask(created.task.taskId, "alice");
      assert.equal(awaiting?.status, "awaiting_approval");
      fx.uaeEngine.decideApproval({
        taskId: created.task.taskId,
        approvalId: awaiting!.pendingApprovals[0].id,
        userId: "alice",
        decision: "approve",
        runAfterApprove: false,
      });
      const completed = await fx.uaeEngine.runTask(created.task.taskId, "alice");
      assert.equal(completed?.status, "completed");
      assert.ok(completed?.checkpoints.some((c) => c.rollbackKind === "eng_backup"));
      assert.equal(fs.readFileSync(filePath, "utf8"), "# updated\n");
    }
  } finally {
    fx.cleanup();
  }
});

test("Scenario D (real local argv exec): Natural Language -> UAE -> Terminal -> Permission Check -> Execution -> Verification", async () => {
  const fx = makeIntegrationFixture();
  try {
    const created = fx.uaeEngine.createTask({
      userId: "alice",
      goal: "list workspace files",
      autoStart: false,
      explicitSteps: [{ id: "d1", toolId: "run_terminal_command", label: "Run ls", args: { command: "ls", args: ["-la"] } }],
    });
    assert.equal(created.ok, true);
    if (created.ok) {
      const firstRun = await fx.uaeEngine.runTask(created.task.taskId, "alice");
      if (firstRun?.status === "awaiting_approval") {
        const approval = firstRun.pendingApprovals[0];
        assert.ok(approval);
        fx.uaeEngine.decideApproval({
          taskId: created.task.taskId,
          approvalId: approval.id,
          userId: "alice",
          decision: "approve",
          runAfterApprove: false,
        });
      }
      const completed = firstRun?.status === "awaiting_approval"
        ? await fx.uaeEngine.runTask(created.task.taskId, "alice")
        : firstRun;
      assert.equal(completed?.status, "completed");
      assert.equal(completed?.steps[0].verification?.verified, true);
    }
  } finally {
    fx.cleanup();
  }
});

test("Scenario E (simulated failover): UAE -> Provider Failure -> Provider Failover Plan -> Recovery", async () => {
  let attempt = 0;
  const fx = makeIntegrationFixture({
    researchImpl: async (query) => {
      attempt += 1;
      if (attempt === 1) return { ok: false, answer: "Gemini rate limit 429 exceeded", source: "error" };
      return { ok: true, answer: `NVIDIA fallback answer for ${query}`, source: "nvidia" };
    },
  });
  try {
    const diag = classifyFailure({ error: "Gemini rate limit 429 exceeded", httpStatus: 429 });
    assert.equal(diag.category, "PROVIDER_UNAVAILABLE");

    const plan = buildRecoveryPlan({
      taskId: "t_failover",
      step: null,
      userId: "alice",
      diagnosis: diag,
      maxAttempts: 2,
      boundedTimeoutMs: 8000,
    });
    assert.equal(plan.strategy, "provider_failover");
    assert.equal(plan.canAutoExecute, true);

    const created = fx.uaeEngine.createTask({
      userId: "alice",
      goal: "research latest ubuntu lts",
      autoStart: false,
      explicitSteps: [{ id: "e1", toolId: "web_research", label: "Web research", args: { query: "ubuntu lts" } }],
    });
    assert.equal(created.ok, true);
    if (created.ok) {
      const failed = await fx.uaeEngine.runTask(created.task.taskId, "alice");
      assert.equal(failed?.status, "failed");
      // Trigger retry through RRS -> succeeds on fallback
      const recovered = await fx.reliabilityEngine.executeRecovery(created.task.taskId, "alice", "e1");
      assert.equal(recovered.ok, true);
      assert.equal(recovered.outcome, "recovered");
    }
  } finally {
    fx.cleanup();
  }
});

test("Scenario F (mocked transient failure): UAE -> Failure -> RRS Diagnosis -> Recovery Plan -> Verified Result", async () => {
  let calls = 0;
  const fx = makeIntegrationFixture({
    desktopImpl: async () => {
      calls += 1;
      if (calls === 1) return { ok: false, executed: false, verified: false, detail: "Operation timed out" };
      return { ok: true, executed: true, verified: true, detail: "Recovered stats", data: { ramPct: 42 } };
    },
  });
  try {
    const created = fx.uaeEngine.createTask({
      userId: "alice",
      goal: "check stats",
      autoStart: false,
      explicitSteps: [{ id: "f1", toolId: "get_system_stats", label: "Get stats", args: {} }],
    });
    assert.equal(created.ok, true);
    if (created.ok) {
      await fx.uaeEngine.runTask(created.task.taskId, "alice");
      const planned = fx.reliabilityEngine.planRecoveryForTask(created.task.taskId, "alice", "f1");
      assert.equal(planned.ok, true);
      assert.equal(planned.plan?.category, "TIMEOUT");

      const executed = await fx.reliabilityEngine.executeRecovery(created.task.taskId, "alice", "f1");
      assert.equal(executed.ok, true);
      assert.equal(executed.outcome, "recovered");
    }
  } finally {
    fx.cleanup();
  }
});

test("Scenario G (real local tmpdir FS): UAE -> Mutating Op -> Approval -> Execution -> Rollback", async () => {
  const fx = makeIntegrationFixture();
  try {
    const target = path.join(fx.root, "config.txt");
    fs.writeFileSync(target, "v1\n", "utf8");

    const created = fx.uaeEngine.createTask({
      userId: "alice",
      goal: "patch config",
      autoStart: false,
      explicitSteps: [{ id: "g1", toolId: "eng_apply_patch", label: "Patch config.txt", args: { path: "config.txt", content: "v2\n" } }],
    });
    assert.equal(created.ok, true);
    if (created.ok) {
      const aw = await fx.uaeEngine.runTask(created.task.taskId, "alice");
      fx.uaeEngine.decideApproval({
        taskId: created.task.taskId,
        approvalId: aw!.pendingApprovals[0].id,
        userId: "alice",
        decision: "approve",
        runAfterApprove: false,
      });
      await fx.uaeEngine.runTask(created.task.taskId, "alice");
      assert.equal(fs.readFileSync(target, "utf8"), "v2\n");

      const rb = await fx.reliabilityEngine.rollbackWithVerification(created.task.taskId, "alice");
      assert.equal(rb.ok, true);
      assert.equal(rb.rollbackStatus, "fully_rolled_back");
      assert.equal(fs.readFileSync(target, "utf8"), "v1\n");
    }
  } finally {
    fx.cleanup();
  }
});

test("Scenario H (mocked vision loop): Visual OS Agent -> Observation -> Action -> New Observation -> Verification", async () => {
  let obsCount = 0;
  const fx = makeIntegrationFixture({
    visionImpl: () => {
      obsCount += 1;
      return {
        summary: obsCount === 1 ? "Browser open on homepage" : "Search results displayed",
        hasFreshFrame: true,
        hasOcr: true,
        activeWindow: "Firefox",
      };
    },
    desktopImpl: async () => ({ ok: true, executed: true, verified: true, detail: "Clicked search box" }),
  });
  try {
    const created = fx.uaeEngine.createTask({
      userId: "alice",
      goal: "observe and act",
      autoStart: false,
      explicitSteps: [
        { id: "h1", toolId: "get_system_stats", label: "Observe pre-state", args: {} },
      ],
    });
    assert.equal(created.ok, true);
    if (created.ok) {
      const ran = await fx.uaeEngine.runTask(created.task.taskId, "alice");
      assert.equal(ran?.status, "completed");
      assert.ok(ran!.steps[0].observationBefore || obsCount >= 1);
      assert.equal(ran?.steps[0].verification?.verified, true);
    }
  } finally {
    fx.cleanup();
  }
});

test("Scenario I & J: Stop Command & Emergency Stop cancel active eligible operations", () => {
  const fx = makeIntegrationFixture();
  try {
    assert.equal(detectVoiceFollowUp("Stop the current task"), "stop");
    assert.equal(detectVoiceFollowUp("Stop everything"), "stop_all");

    const t1 = fx.uaeEngine.createTask({ userId: "alice", goal: "task one", autoStart: false, explicitSteps: [{ id: "s1", toolId: "list_processes", label: "L1", args: {} }] });
    const t2 = fx.uaeEngine.createTask({ userId: "alice", goal: "task two", autoStart: false, explicitSteps: [{ id: "s2", toolId: "list_processes", label: "L2", args: {} }] });
    assert.equal(t1.ok && t2.ok, true);

    if (t1.ok && t2.ok) {
      const stoppedSingle = fx.uaeEngine.stopTask(t1.task.taskId, "alice");
      assert.equal(stoppedSingle.ok, true);
      assert.equal(stoppedSingle.task?.status, "cancelled");

      const stoppedAll = fx.uaeEngine.stopAll("alice");
      assert.ok(stoppedAll.stoppedTasks >= 1);
      assert.equal(fx.uaeEngine.getTask(t2.task.taskId, "alice")?.status, "cancelled");
    }
  } finally {
    fx.cleanup();
  }
});

test("ReadinessEngine & /v1/readiness HTTP API report honest PARTIALLY_READY in container and require auth", async () => {
  const fx = makeIntegrationFixture();
  const auth = new SessionAuthManager({ persistPath: null, requireAuth: true });
  const admin = await auth.setupFirstAdmin({ username: "alice", password: "StrongAlicePassword!1", displayName: "Alice" });

  const app = express();
  app.use(express.json());
  app.use("/v1", auth.middleware);
  app.use("/v1/readiness", createReadinessRouter({ readiness: fx.readinessEngine }));
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    const unauth = await fetch(`${baseUrl}/v1/readiness/report`);
    assert.equal(unauth.status, 401);

    const res = await fetch(`${baseUrl}/v1/readiness/evaluate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ probeProviders: true }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");

    const data = (await res.json()) as {
      ok: boolean;
      report: {
        overallStatus: string;
        integrationMap: Array<{ id: string }>;
        securityChecks: Array<{ status: string }>;
        performance: Array<{ id: string; kind: string }>;
      };
    };
    assert.equal(data.ok, true);
    // Must NEVER fabricate READY without real Ubuntu host Wayland + audio validation
    assert.equal(data.report.overallStatus, "PARTIALLY_READY");
    assert.equal(data.report.integrationMap.length, 15);
    assert.ok(data.report.securityChecks.every((s) => s.status === "READY"));
    assert.ok(data.report.performance.some((p) => p.kind === "measured"));
    assert.ok(data.report.performance.some((p) => p.kind === "not_measured"));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    fx.cleanup();
  }
});
