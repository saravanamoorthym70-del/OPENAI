import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request, type Response } from "express";
import { UniversalToolRegistry } from "./universalToolRegistry.ts";
import { PermissionManager } from "./permissionManager.ts";
import { TerminalExecutor } from "./terminalExecutor.ts";
import { PersistentMemoryStore } from "./memoryStore.ts";
import { AuditLogger, SessionAuthManager, type AuthedRequest } from "./security.ts";
import { UniversalActionEngine } from "./universalActionEngine.ts";
import { ReliabilityEngine } from "./reliabilityEngine.ts";
import { ReadinessEngine } from "./readinessEngine.ts";
import { VoiceIntelligenceBridge } from "./voiceIntelligenceBridge.ts";
import { createVoiceBridgeRouter } from "./voiceRouter.ts";
import { createUaeRouter } from "./uaeRouter.ts";
import { createReliabilityRouter } from "./reliabilityRouter.ts";
import { createReadinessRouter } from "./readinessRouter.ts";
import { createCompanionRuntime } from "./companionRouter.ts";
import { createUrdieRuntime } from "./urdieRouter.ts";

interface IntegrationHarness {
  baseUrl: string;
  root: string;
  aliceToken: string;
  aliceId: string;
  bobToken: string;
  bobId: string;
  conversationCalls: string[];
  desktopCalls: Array<{ tool: string; args: Record<string, unknown> }>;
  uaeEngine: UniversalActionEngine;
  close: () => Promise<void>;
}

async function createHarness(): Promise<IntegrationHarness> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-uvos-"));
  const auditLogger = new AuditLogger({ persistPath: null });
  const permissionManager = new PermissionManager({ persistPath: null, auditLogger });
  const terminalExecutor = new TerminalExecutor({ allowedRoots: [root], permissionManager, auditLogger });
  const memoryStore = new PersistentMemoryStore({ persistPath: null });
  const registry = new UniversalToolRegistry();

  const auth = new SessionAuthManager({ persistPath: null, requireAuth: true });
  const alice = await auth.setupFirstAdmin({
    username: "alice",
    password: "StrongAlicePassword!1",
    displayName: "Alice",
  });
  const bobCreated = await auth.createUser({
    username: "bob",
    password: "StrongBobPassword!1",
    role: "user",
  });
  const bobLogin = await auth.login("bob", "StrongBobPassword!1");

  const conversationCalls: string[] = [];
  const desktopCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  let interruptGen = 0;

  const companion = createCompanionRuntime({
    memoryDir: root,
    getInterruptGeneration: () => interruptGen,
    bumpInterruptGeneration: () => ++interruptGen,
    getUserId: (req) => (req as AuthedRequest).userId || "local-default",
    memoryStore,
    auditLogger,
  });

  const uaeEngine = new UniversalActionEngine({
    workspaceRoot: root,
    allowedRoots: [root],
    registry,
    permissionManager,
    terminalExecutor,
    memoryStore,
    auditLogger,
    transcriptDedupWindowMs: 4000,
    executeDesktopTool: async (tool, args) => {
      desktopCalls.push({ tool, args });
      if (tool === "create_file" && typeof args.path === "string") {
        const dest = path.join(root, path.basename(args.path));
        fs.writeFileSync(dest, String(args.content || ""), "utf8");
        return { ok: true, executed: true, verified: true, detail: `Created ${dest}`, data: { path: dest } };
      }
      return { ok: true, executed: true, verified: true, detail: `Executed ${tool}`, data: { tool, args } };
    },
    getVisualObservation: () => ({
      summary: "Headless integration test desktop",
      hasFreshFrame: false,
      hasOcr: false,
      activeWindow: undefined,
    }),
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
    getActiveTerminalJobs: (uid) => terminalExecutor.listJobs({ userId: uid }).active.length,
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
    getActiveTerminalJobs: (uid) => terminalExecutor.listJobs({ userId: uid }).active.length,
    getProviderConfig: () => ({
      geminiConfigured: false,
      nvidiaConfigured: false,
      ollamaUrl: "",
      omniRouteUrl: "",
    }),
    probeOllama: async () => ({ reachable: false }),
    probeOmniRoute: async () => ({ reachable: false }),
  });

  reliabilityEngine.setProviderDiagnosticsGetter(() => readinessEngine.getLastProviderDiagnostics());

  const voiceBridge = new VoiceIntelligenceBridge({
    uaeEngine,
    reliabilityEngine,
    readinessEngine,
    transcriptDedupWindowMs: 4000,
    interruptedMutationGuardMs: 60_000,
    onStopSpeech: async (userId, reason) => {
      terminalExecutor.cancelAllForUser(userId);
      const stopped = await companion.triggerGlobalStop(reason);
      return { cancelledDesktopApprovals: stopped.cancelledApprovals };
    },
    getActiveApplicationContext: () => null,
    runConversation: async ({ transcript, language }) => {
      conversationCalls.push(transcript);
      const text =
        language === "ta-IN"
          ? "வணக்கம்! உதவத் தயாராக இருக்கிறேன்."
          : language === "ta-Latn"
            ? "Naan ready ah irukken, sollunga."
            : "Here is a concise explanation.";
      return { text, provider: "test-stub", model: "deterministic-v1" };
    },
  });
  companion.setVoiceBridge(voiceBridge);

  const getUserId = (req: Request) => (req as AuthedRequest).userId || "local-default";
  const app = express();
  app.use(express.json());
  app.use("/v1", auth.middleware);

  const urdieRuntime = createUrdieRuntime({
    getUserId,
    auditLogger,
    localAgent: {
      isConnected: () => false,
      executeAction: async () => ({
        ok: false,
        executed: false,
        simulated: false,
        backend: "none",
        detail: "Disconnected in headless test.",
      }),
      notifyStop: async () => undefined,
    },
    onEmergencyStop: async (userId, reason) => {
      uaeEngine.stopAll(userId);
      terminalExecutor.cancelAllForUser(userId);
      await companion.triggerGlobalStop(reason);
    },
  });

  app.use("/v1/voice", createVoiceBridgeRouter({ bridge: voiceBridge, getUserId }));
  app.use("/v1/uae", createUaeRouter({ engine: uaeEngine, registry, getUserId }));
  app.use("/v1/reliability", createReliabilityRouter({ reliability: reliabilityEngine, uaeEngine, getUserId }));
  app.use("/v1/readiness", createReadinessRouter({ readiness: readinessEngine, getUserId }));
  app.use("/v1/realtime", urdieRuntime.router);
  app.use("/v1/companion", companion.router);

  // Mirror hardened legacy approval endpoints from server.ts
  app.post("/v1/approvals/:id/approve", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const approvalId = String(req.params.id || "").trim();
    for (const task of uaeEngine.listTasks(userId, 100)) {
      const match = task.pendingApprovals.find((a) => a.id === approvalId && a.userId === userId);
      if (match) {
        const out = uaeEngine.decideApproval({
          taskId: task.taskId,
          approvalId,
          userId,
          decision: "approve",
        });
        return res.status(out.status).json({ ...out, approved: out.ok, denied: false });
      }
    }
    return res.status(404).json({ ok: false, error: "Pending approval not found for this user." });
  });

  app.post("/v1/approvals/:id/deny", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const approvalId = String(req.params.id || "").trim();
    for (const task of uaeEngine.listTasks(userId, 100)) {
      const match = task.pendingApprovals.find((a) => a.id === approvalId && a.userId === userId);
      if (match) {
        const out = uaeEngine.decideApproval({
          taskId: task.taskId,
          approvalId,
          userId,
          decision: "reject",
        });
        return res.status(out.status).json({ ...out, approved: false, denied: out.ok });
      }
    }
    return res.status(404).json({ ok: false, error: "Pending approval not found for this user." });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

  return {
    baseUrl,
    root,
    aliceToken: alice.token!,
    aliceId: alice.user!.id,
    bobToken: bobLogin.token!,
    bobId: bobCreated.user!.id,
    conversationCalls,
    desktopCalls,
    uaeEngine,
    close: async () => {
      terminalExecutor.cancelAllForUser();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

async function reqJson(baseUrl: string, method: string, urlPath: string, token?: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

test("All Unified Voice OS endpoints reject unauthenticated requests with 401", async () => {
  const h = await createHarness();
  try {
    const endpoints: Array<[string, string]> = [
      ["GET", "/v1/voice/context"],
      ["POST", "/v1/voice/turn"],
      ["GET", "/v1/uae/registry"],
      ["GET", "/v1/reliability/health"],
      ["GET", "/v1/readiness/report"],
      ["POST", "/v1/approvals/nonexistent/approve"],
      ["POST", "/v1/approvals/nonexistent/deny"],
    ];
    for (const [method, urlPath] of endpoints) {
      const res = await reqJson(h.baseUrl, method, urlPath, undefined, method === "POST" ? {} : undefined);
      assert.equal(res.status, 401, `${method} ${urlPath} should require authentication`);
    }
  } finally {
    await h.close();
  }
});

test("UAE registry exposes the full 80-tool catalog with reconciled aliases and Level 3 restriction", async () => {
  const h = await createHarness();
  try {
    const res = await reqJson(h.baseUrl, "GET", "/v1/uae/registry", h.aliceToken);
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.summary.total, 80);
    assert.equal(res.json.summary.canonicalCount, 68);
    assert.equal(res.json.summary.aliasCount, 12);
    assert.equal(res.json.summary.byLevel.level3, 0);
    assert.equal(
      res.json.summary.byLevel.level1 + res.json.summary.byLevel.level2 + res.json.summary.byLevel.level3,
      80,
    );
    assert.deepEqual(res.json.summary.restrictedScopes, ["system.root_shell"]);
    assert.equal(Object.keys(res.json.summary.byDomain).length, 10);

    const byId = new Map<string, Record<string, unknown>>(
      (res.json.tools as Array<Record<string, unknown>>).map((t) => [String(t.id), t]),
    );
    assert.equal(byId.get("launch_app")?.canonicalId, "open_application");
    assert.equal(byId.get("launch_app")?.permissionLevel, byId.get("open_application")?.permissionLevel);
    assert.equal(byId.get("launch_app")?.permissionScope, byId.get("open_application")?.permissionScope);

    assert.equal(byId.get("mouse_move")?.canonicalId, "move_mouse");
    assert.equal(byId.get("mouse_move")?.permissionLevel, byId.get("move_mouse")?.permissionLevel);
    assert.equal(byId.get("mouse_move")?.permissionScope, byId.get("move_mouse")?.permissionScope);

    assert.equal(byId.get("clipboard_read")?.canonicalId, "read_clipboard");
    assert.equal(byId.get("clipboard_read")?.mutating, false);
    assert.equal(byId.get("read_clipboard")?.mutating, false);

    assert.equal(byId.get("run_command")?.canonicalId, "run_terminal_command");
    assert.equal(byId.get("run_command")?.permissionLevel, 2);
    assert.equal(byId.get("run_terminal_command")?.permissionScope, "terminal.exec");
    assert.equal(byId.get("mouse_click")?.permissionLevel, 2);
  } finally {
    await h.close();
  }
});

test("Legacy approval endpoints return 404 for unknown IDs and enforce per-user ownership", async () => {
  const h = await createHarness();
  try {
    const unknownApprove = await reqJson(h.baseUrl, "POST", "/v1/approvals/fake-id/approve", h.aliceToken);
    assert.equal(unknownApprove.status, 404);
    const unknownDeny = await reqJson(h.baseUrl, "POST", "/v1/approvals/fake-id/deny", h.aliceToken);
    assert.equal(unknownDeny.status, 404);

    // Create a real UAE task owned by Alice that requires approval (filesystem write / terminal)
    const created = await reqJson(h.baseUrl, "POST", "/v1/uae/tasks", h.aliceToken, {
      goal: "Create approval test file",
      source: "api",
      autoStart: true,
      steps: [
        {
          id: "step_write",
          toolId: "create_file",
          label: "Write guarded file",
          args: { path: "guarded.txt", content: "hello" },
          forceApproval: true,
        },
      ],
    });
    assert.equal(created.status, 201);
    const taskId = created.json.task.taskId as string;

    // Wait briefly for task scheduler tick to create pending approval
    await new Promise((r) => setTimeout(r, 80));
    const taskRes = await reqJson(h.baseUrl, "GET", `/v1/uae/tasks/${taskId}`, h.aliceToken);
    assert.equal(taskRes.status, 200);
    const pending = taskRes.json.task.pendingApprovals || [];
    if (pending.length > 0) {
      const approvalId = pending[0].id as string;
      // Bob cannot see Alice's task or approve Alice's approval
      const bobTask = await reqJson(h.baseUrl, "GET", `/v1/uae/tasks/${taskId}`, h.bobToken);
      assert.equal(bobTask.status, 404);
      const bobApprove = await reqJson(h.baseUrl, "POST", `/v1/approvals/${approvalId}/approve`, h.bobToken);
      assert.equal(bobApprove.status, 404);

      // Alice can deny her own pending approval
      const aliceDeny = await reqJson(h.baseUrl, "POST", `/v1/approvals/${approvalId}/deny`, h.aliceToken);
      assert.equal(aliceDeny.status, 200);
      assert.equal(aliceDeny.json.denied, true);
    }
  } finally {
    await h.close();
  }
});

test("Voice turn routes EN, Tamil, and Tanglish conversations cleanly and keeps user contexts isolated", async () => {
  const h = await createHarness();
  try {
    const en = await reqJson(h.baseUrl, "POST", "/v1/voice/turn", h.aliceToken, {
      transcript: "Explain how Wayland differs from X11",
    });
    assert.equal(en.status, 200);
    assert.equal(en.json.routing_target, "conversation");
    assert.equal(en.json.detected_language, "en-IN");

    const ta = await reqJson(h.baseUrl, "POST", "/v1/voice/turn", h.aliceToken, {
      transcript: "வணக்கம், உலாவியைப் பற்றி சொல்லுங்கள்",
    });
    assert.equal(ta.status, 200);
    assert.equal(ta.json.routing_target, "conversation");
    assert.equal(ta.json.detected_language, "ta-IN");

    const tanglish = await reqJson(h.baseUrl, "POST", "/v1/voice/turn", h.aliceToken, {
      transcript: "enna panra, Linux architecture pathi sollu",
    });
    assert.equal(tanglish.status, 200);
    assert.equal(tanglish.json.routing_target, "conversation");
    assert.equal(tanglish.json.detected_language, "ta-Latn");

    const aliceCid = en.json.conversationId as string;
    const bobCtx = await reqJson(
      h.baseUrl,
      "GET",
      `/v1/voice/context?conversationId=${encodeURIComponent(aliceCid)}`,
      h.bobToken,
    );
    assert.equal(bobCtx.status, 404);
  } finally {
    await h.close();
  }
});

test("RRS health, diagnostics, and PRHV readiness return honest cloud-container status", async () => {
  const h = await createHarness();
  try {
    const health = await reqJson(h.baseUrl, "GET", "/v1/reliability/health", h.aliceToken);
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.ok(health.json.report.overallStatus);

    const diag = await reqJson(h.baseUrl, "POST", "/v1/reliability/diagnostics", h.aliceToken);
    assert.equal(diag.status, 200);
    assert.equal(diag.json.ok, true);

    const readiness = await reqJson(h.baseUrl, "GET", "/v1/readiness/report", h.aliceToken);
    assert.equal(readiness.status, 200);
    assert.equal(readiness.json.ok, true);
    assert.notEqual(readiness.json.report.overallStatus, "READY");
    assert.ok(Array.isArray(readiness.json.report.pendingHostValidation));
    assert.ok(readiness.json.report.pendingHostValidation.length > 0);
  } finally {
    await h.close();
  }
});

test("Voice stop-all halts active voice and task state cleanly", async () => {
  const h = await createHarness();
  try {
    const stopRes = await reqJson(h.baseUrl, "POST", "/v1/voice/stop-all", h.aliceToken, {
      reason: "Integration test emergency stop",
    });
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.json.ok, true);
    assert.equal(typeof stopRes.json.stoppedTasks, "number");
    assert.equal(typeof stopRes.json.cancelledJobs, "number");
    assert.ok(stopRes.json.context);
  } finally {
    await h.close();
  }
});

test("terminal.exec stays strictly Level 2 and VisualContextStore/UAE forward activeWindow, resolution, and 0..1000 bounds", async () => {
  const { classifyTerminalCommand } = await import("./terminalExecutor.ts");
  const { VisualContextStore } = await import("./desktopEngine.ts");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-meta-"));
  try {
    const ro = classifyTerminalCommand({ command: "ls", args: ["-la"], cwd: root, allowedRoots: [root] });
    assert.equal(ro.level, 1);
    assert.equal(ro.scope, "terminal.read");

    const mut = classifyTerminalCommand({ command: "rm", args: ["temp.txt"], cwd: root, allowedRoots: [root] });
    assert.equal(mut.level, 2);
    assert.equal(mut.scope, "terminal.exec");

    const store = new VisualContextStore();
    store.ingestFrame({
      frameSha256: "abc123",
      source: "local_agent",
      activeWindow: "Visual Studio Code",
      width: 1920,
      height: 1080,
    });
    const meta = store.getFrameMetadata();
    assert.equal(meta.activeWindow, "Visual Studio Code");
    assert.equal(meta.width, 1920);
    assert.equal(meta.height, 1080);
    assert.deepEqual(meta.normalizedBounds, { minX: 0, minY: 0, maxX: 1000, maxY: 1000 });

    const auditLogger = new AuditLogger({ persistPath: null });
    const permissionManager = new PermissionManager({ persistPath: null, auditLogger });
    const terminalExecutor = new TerminalExecutor({ allowedRoots: [root], permissionManager, auditLogger });
    const uae = new UniversalActionEngine({
      workspaceRoot: root,
      allowedRoots: [root],
      registry: new UniversalToolRegistry(),
      permissionManager,
      terminalExecutor,
      auditLogger,
      getVisualObservation: () => ({
        summary: "Frame ready",
        hasFreshFrame: true,
        hasOcr: false,
        activeWindow: meta.activeWindow ?? undefined,
        screenWidth: meta.width ?? undefined,
        screenHeight: meta.height ?? undefined,
        normalizedBounds: meta.normalizedBounds,
      }),
    });
    const created = uae.createTask({
      userId: "alice",
      goal: "Observe desktop state",
      autoStart: false,
      explicitSteps: [{ id: "s1", toolId: "get_desktop_status", label: "Check desktop", args: {} }],
    });
    assert.equal(created.ok, true);
    if (created.ok) {
      await uae.runTask(created.task.taskId, "alice");
      const ctx = uae.getContext("alice");
      assert.equal(ctx.currentApp, "Visual Studio Code");
      assert.deepEqual(ctx.screenResolution, { width: 1920, height: 1080 });
      assert.deepEqual(ctx.normalizedBounds, { minX: 0, minY: 0, maxX: 1000, maxY: 1000 });
    }

    store.release();
    const cleared = store.getFrameMetadata();
    assert.equal(cleared.activeWindow, null);
    assert.equal(cleared.width, null);
    assert.equal(cleared.height, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
