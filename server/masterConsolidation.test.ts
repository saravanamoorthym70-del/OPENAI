import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request, type Response } from "express";
import { UniversalToolRegistry } from "./universalToolRegistry.ts";
import { PermissionManager, PERMISSION_SCOPES, type PermissionScope } from "./permissionManager.ts";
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
import { createSkydiveRouter } from "./skydiveRouter.ts";
import { createEngineeringRuntime } from "./engineeringRouter.ts";
import { createUrdieRuntime } from "./urdieRouter.ts";
import { MultiAgentOrchestrator, planMultiAgentTask } from "./orchestrator.ts";
import { classifyIntent, detectLanguage } from "./intentRouter.ts";
import { parseDesktopVoiceCommand } from "./voiceCommandRouter.ts";

interface ConsolidatedHarness {
  baseUrl: string;
  agentUrl: string;
  root: string;
  aliceToken: string;
  aliceId: string;
  bobToken: string;
  bobId: string;
  uaeEngine: UniversalActionEngine;
  reliabilityEngine: ReliabilityEngine;
  permissionManager: PermissionManager;
  companion: ReturnType<typeof createCompanionRuntime>;
  agentCalls: Array<{ path: string; body: Record<string, unknown> }>;
  setTransientAgentFailCount: (n: number) => void;
  setAgentOnline: (online: boolean) => void;
  close: () => Promise<void>;
}

async function createConsolidatedHarness(): Promise<ConsolidatedHarness> {
  const prevDisablePersist = process.env.ULTRON_DISABLE_PERSISTED_PAIRING;
  process.env.ULTRON_DISABLE_PERSISTED_PAIRING = "1";

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-master-"));
  const auditLogger = new AuditLogger({ persistPath: null });
  const permissionManager = new PermissionManager({ persistPath: null, auditLogger });
  const terminalExecutor = new TerminalExecutor({ allowedRoots: [root], permissionManager, auditLogger });
  const memoryStore = new PersistentMemoryStore({ persistPath: null });
  const registry = new UniversalToolRegistry();

  // Loopback mock Python Linux desktop agent (zero real hardware calls)
  let agentOnline = true;
  let transientAgentFailCount = 0;
  const agentCalls: Array<{ path: string; body: Record<string, unknown> }> = [];

  const agentServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (!agentOnline) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "agent temporarily unavailable" }));
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsedBody: Record<string, unknown> = {};
      try {
        parsedBody = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        parsedBody = {};
      }
      const urlPath = (req.url || "/").split("?")[0];
      agentCalls.push({ path: urlPath, body: parsedBody });

      if (urlPath === "/v1/health" || urlPath === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, status: "ready", active_window: "Mozilla Firefox" }));
        return;
      }
      if (urlPath === "/v1/screen/status" || urlPath === "/vision/capture") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            active_window: "Visual Studio Code",
            ocr_text: "Ready in OpenUltron",
            screen_width: 1920,
            screen_height: 1080,
          }),
        );
        return;
      }
      if (urlPath === "/v1/execute" || urlPath === "/execute" || urlPath === "/desktop/execute") {
        if (transientAgentFailCount > 0) {
          transientAgentFailCount -= 1;
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, executed: false, error: "ECONNRESET transient timeout" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            executed: true,
            verified: true,
            active_window: String(parsedBody.app || parsedBody.url || "Google Chrome"),
            detail: `Executed ${String(parsedBody.tool || "action")} on loopback agent`,
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise<void>((resolve) => agentServer.listen(0, "127.0.0.1", resolve));
  const agentAddr = agentServer.address();
  assert(agentAddr && typeof agentAddr !== "string");
  const agentUrl = `http://127.0.0.1:${agentAddr.port}`;
  const prevAgentUrl = process.env.ULTRON_AGENT_URL;
  process.env.ULTRON_AGENT_URL = agentUrl;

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
    transcriptDedupWindowMs: 4_000,
    maxReadOnlyRetries: 2,
    retryBackoffMs: 5,
    executeDesktopTool: async (tool, args) => {
      if (!agentOnline) {
        return {
          ok: false,
          executed: false,
          verified: false,
          disconnected: true,
          detail: "Local Linux desktop agent is disconnected.",
        };
      }
      if (transientAgentFailCount > 0) {
        transientAgentFailCount -= 1;
        return {
          ok: false,
          executed: false,
          verified: false,
          detail: "ECONNRESET temporary network timeout from agent",
        };
      }
      const res = await fetch(`${agentUrl}/v1/execute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tool, ...args }),
      });
      if (!res.ok) {
        return { ok: false, executed: false, verified: false, detail: `HTTP ${res.status} temporary failure` };
      }
      const payload = (await res.json()) as { detail?: string; active_window?: string };
      return {
        ok: true,
        executed: true,
        verified: true,
        detail: payload.detail || `Executed ${tool}`,
        data: { tool, args, activeWindow: payload.active_window || "Google Chrome" },
      };
    },
    getVisualObservation: () => ({
      summary: "Ubuntu GNOME Wayland Workspace",
      hasFreshFrame: agentOnline,
      hasOcr: agentOnline,
      activeWindow: agentOnline ? "Visual Studio Code" : undefined,
      screenWidth: 1920,
      screenHeight: 1080,
      normalizedBounds: { minX: 0, minY: 0, maxX: 1000, maxY: 1000 },
    }),
  });

  const reliabilityEngine = new ReliabilityEngine({
    uaeEngine,
    permissionManager,
    memoryStore,
    auditLogger,
    workspaceRoot: root,
    isLocalAgentConnected: () => agentOnline,
    getProviderHealth: () => ({
      geminiConfigured: false,
      nvidiaConfigured: false,
      ollamaReachable: false,
      omniRouteReachable: false,
    }),
    getActiveTerminalJobs: (uid) => terminalExecutor.listJobs({ userId: uid }).active.length,
    checkYdotoolSocket: () => ({ exists: false, path: "/run/openultron-ydotoold/1000.sock" }),
  });

  uaeEngine.setToolActionListener((ev) => {
    reliabilityEngine.recordToolAction(ev);
  });

  const readinessEngine = new ReadinessEngine({
    uaeEngine,
    reliabilityEngine,
    permissionManager,
    memoryStore,
    workspaceRoot: root,
    isLocalAgentConnected: () => agentOnline,
    getScreenStatus: () => ({ hasFreshFrame: agentOnline, hasOcr: agentOnline, hasAccessibility: agentOnline }),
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
    transcriptDedupWindowMs: 4_000,
    interruptedMutationGuardMs: 60_000,
    onStopSpeech: async (userId, reason) => {
      terminalExecutor.cancelAllForUser(userId);
      const stopped = await companion.triggerGlobalStop(reason);
      return { cancelledDesktopApprovals: stopped.cancelledApprovals };
    },
    getActiveApplicationContext: () => (agentOnline ? "Visual Studio Code" : null),
    runConversation: async ({ transcript, language }) => ({
      text:
        language === "ta-IN"
          ? `பதில்: ${transcript}`
          : language === "ta-Latn"
            ? `Seri: ${transcript}`
            : `Understood: ${transcript}`,
      provider: "test-stub",
    }),
  });
  companion.setVoiceBridge(voiceBridge);

  const getUserId = (req: Request) => (req as AuthedRequest).userId || "local-default";
  const pendingLegacyApprovals: Array<{ id: string; userId: string; status: string }> = [
    { id: "leg-alice-1", userId: alice.user!.userId, status: "pending" },
  ];
  const sentinelLook = new Map<string, "orb" | "humanoid">();

  const app = express();
  app.use(express.json());
  app.get("/health", (_req, res) => {
    res.json({ ok: true, status: "ok" });
  });
  app.use("/v1", auth.middleware);
  app.use("/api", auth.middleware);

  app.get("/v1/system/health", (_req, res) => {
    res.json({ ok: true, providers: {}, status: "ok" });
  });

  app.get("/v1/approvals/pending", (req, res) => {
    const uid = getUserId(req);
    const uaePending = uaeEngine
      .listTasks(uid, 100)
      .flatMap((t) =>
        t.pendingApprovals
          .filter((a) => a.status === "pending" && a.userId === uid)
          .map((a) => ({ id: a.id, taskId: t.taskId, toolId: a.toolId, scope: a.scope, status: a.status })),
      );
    const legacy = pendingLegacyApprovals.filter((a) => a.userId === uid && a.status === "pending");
    res.json({ actions: [...uaePending, ...legacy] });
  });

  const decideLegacy = (decision: "approve" | "reject", req: Request, res: Response) => {
    const uid = getUserId(req);
    const id = String(req.params.id || "");
    for (const task of uaeEngine.listTasks(uid, 100)) {
      if (task.pendingApprovals.some((a) => a.id === id && a.userId === uid)) {
        const out = uaeEngine.decideApproval({ taskId: task.taskId, approvalId: id, userId: uid, decision });
        return res.status(out.status).json(out);
      }
    }
    const found = pendingLegacyApprovals.find((a) => a.id === id && a.userId === uid);
    if (!found) return res.status(404).json({ ok: false, error: "Pending approval not found for this user." });
    if (found.status !== "pending") return res.status(409).json({ ok: false, error: "Approval is no longer pending." });
    found.status = decision === "approve" ? "approved" : "rejected";
    return res.json({ ok: true, id, status: found.status });
  };
  app.post("/v1/approvals/:id/approve", (req, res) => decideLegacy("approve", req, res));
  app.post("/v1/approvals/:id/deny", (req, res) => decideLegacy("reject", req, res));

  app.get("/v1/permissions", (req, res) => {
    res.json(permissionManager.getPermissions(getUserId(req)));
  });
  app.post("/v1/permissions/:scope", (req, res) => {
    const scope = String(req.params.scope || "") as PermissionScope;
    const out = permissionManager.setScope(getUserId(req), scope, {
      enabled: typeof req.body?.enabled === "boolean" ? req.body.enabled : undefined,
    });
    return res.status(out.ok ? 200 : 400).json(out);
  });
  app.get("/v1/capabilities/registry", (req, res) => {
    const perms = permissionManager.getPermissions(getUserId(req));
    res.json({ capabilities: permissionManager.getCapabilityRegistry(), scopes: perms.scopes, levels: perms.levels });
  });

  app.get("/v1/ultron/presence", (req, res) => {
    const look = sentinelLook.get(getUserId(req)) || "orb";
    res.json({ state: "idle", look, sentinel: look === "humanoid" });
  });
  app.post("/v1/ultron/sentinel", (req, res) => {
    const look = req.query.on === "true" ? "humanoid" : "orb";
    sentinelLook.set(getUserId(req), look);
    res.json({ look, sentinel: look === "humanoid" });
  });

  app.use("/v1/companion", companion.router);
  app.use(
    "/api/skydive",
    createSkydiveRouter({
      companion,
      auditLogger,
      getUserId,
      visionAgentUrl: agentUrl,
    }).router,
  );
  app.use(
    "/v1/engineering",
    createEngineeringRuntime({
      workspaceRoot: root,
      getUserId,
      auditLogger,
      memoryStore,
      bridge: { call: async () => ({ status: "idle" }), close: () => undefined },
    }).router,
  );
  app.use(
    "/v1/realtime",
    createUrdieRuntime({
      getUserId,
      auditLogger,
      getVisualOverlay: (uid) => uaeEngine.getUserOverlay(uid),
      localAgent: {
        isConnected: () => agentOnline,
        executeAction: async (action) =>
          agentOnline
            ? { ok: true, executed: true, simulated: false, backend: "loopback-mock", detail: `Executed ${action.verb}` }
            : { ok: false, executed: false, simulated: false, backend: "none", detail: "Disconnected" },
        notifyStop: async () => undefined,
      },
      onEmergencyStop: async (uid) => {
        uaeEngine.stopAll(uid);
      },
    }).router,
  );
  app.use("/v1/uae", createUaeRouter({ engine: uaeEngine, registry, getUserId }));
  app.use("/v1/reliability", createReliabilityRouter({ reliability: reliabilityEngine, uaeEngine, getUserId }));
  app.use("/v1/readiness", createReadinessRouter({ readiness: readinessEngine, getUserId }));
  app.use("/v1/voice", createVoiceBridgeRouter({ bridge: voiceBridge, getUserId }));

  const orchestrator = new MultiAgentOrchestrator({
    auditLogger,
    handlers: {
      desktop: async (step, ctx) => {
        const created = uaeEngine.createTask({
          userId: ctx.userId,
          projectId: ctx.projectId,
          goal: step.label,
          source: "api",
          autoStart: false,
        });
        if (!created.ok) return { ok: false, status: "failed", summary: created.error };
        const finished = await uaeEngine.runTask(created.task.taskId, ctx.userId);
        if (!finished) return { ok: false, status: "failed", summary: "UAE task missing." };
        return {
          ok: finished.status === "completed",
          status: finished.status === "awaiting_approval" ? "blocked" : finished.status === "completed" ? "completed" : "failed",
          summary: finished.summary,
          data: finished,
        };
      },
      memory: async (_step, ctx) => {
        const hits = memoryStore.search(ctx.userId, "test", 5, undefined, ctx.projectId);
        return { ok: true, status: "completed", summary: `Checked ${hits.length} memory item(s).`, data: hits };
      },
      engineering: async () => ({ ok: true, status: "completed", summary: "Repo check ok." }),
    },
  });

  app.post("/v1/orchestrator/run", async (req, res) => {
    const requestText = String(req.body?.request || req.body?.goal || "").trim();
    if (!requestText) return res.status(400).json({ ok: false, error: "request is required." });
    const plan = planMultiAgentTask(requestText, { projectId: "global" });
    const out = await orchestrator.execute({ plan, userId: getUserId(req) });
    res.json(out);
  });

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const addr = server.address();
  assert(addr && typeof addr !== "string");

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    agentUrl,
    root,
    aliceToken: alice.token!,
    aliceId: alice.user!.userId,
    bobToken: bobLogin.token!,
    bobId: bobCreated.user!.id,
    uaeEngine,
    reliabilityEngine,
    permissionManager,
    companion,
    agentCalls,
    setTransientAgentFailCount: (n) => {
      transientAgentFailCount = n;
    },
    setAgentOnline: (online) => {
      agentOnline = online;
    },
    close: async () => {
      terminalExecutor.cancelAllForUser();
      uaeEngine.stopAllUsers();
      server.closeAllConnections?.();
      agentServer.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => agentServer.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
      if (prevAgentUrl === undefined) delete process.env.ULTRON_AGENT_URL;
      else process.env.ULTRON_AGENT_URL = prevAgentUrl;
      if (prevDisablePersist === undefined) delete process.env.ULTRON_DISABLE_PERSISTED_PAIRING;
      else process.env.ULTRON_DISABLE_PERSISTED_PAIRING = prevDisablePersist;
    },
  };
}

async function apiJson(
  url: string,
  opts?: { method?: string; token?: string; body?: unknown },
): Promise<{ status: number; data: Record<string, any> }> {
  const headers: Record<string, string> = {};
  if (opts?.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts?.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(url, {
    method: opts?.method || "GET",
    headers,
    body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = (await res.json()) as Record<string, any>;
  return { status: res.status, data };
}

test("Master Consolidation — Complete endpoint auth/ownership matrix & negative gates", async () => {
  const h = await createConsolidatedHarness();
  try {
    // 1. Public health + unauthenticated 401 checks on every mounted router
    const health = await apiJson(`${h.baseUrl}/health`);
    assert.equal(health.status, 200);

    const protectedGets = [
      "/v1/system/health",
      "/v1/permissions",
      "/v1/capabilities/registry",
      "/v1/approvals/pending",
      "/v1/uae/registry",
      "/v1/uae/context",
      "/v1/uae/pacing",
      "/v1/voice/context",
      "/v1/reliability/health",
      "/v1/reliability/failures",
      "/v1/reliability/audit",
      "/v1/reliability/export",
      "/v1/readiness/report",
      "/v1/companion/status",
      "/v1/engineering/intelligence",
      "/v1/realtime/environment",
      "/v1/ultron/presence",
    ];
    for (const p of protectedGets) {
      const r = await apiJson(`${h.baseUrl}${p}`);
      assert.equal(r.status, 401, `Expected 401 unauthenticated for GET ${p}, got ${r.status}`);
    }

    const protectedPosts = [
      ["/api/skydive/command", { transcript: "open youtube" }],
      ["/v1/voice/turn", { transcript: "hello" }],
      ["/v1/uae/plan", { goal: "inspect repository" }],
      ["/v1/uae/tasks", { goal: "inspect repository" }],
      ["/v1/uae/pacing", { pacingMode: "deliberate" }],
      ["/v1/orchestrator/run", { request: "check repo status" }],
      ["/v1/reliability/diagnostics", {}],
      ["/v1/readiness/evaluate", { probeProviders: false }],
      ["/v1/realtime/sessions", { cursorMode: "virtual" }],
      ["/v1/ultron/sentinel?on=true", {}],
    ] as const;
    for (const [p, body] of protectedPosts) {
      const r = await apiJson(`${h.baseUrl}${p}`, { method: "POST", body });
      assert.equal(r.status, 401, `Expected 401 unauthenticated for POST ${p}, got ${r.status}`);
    }

    // 2. Authorized Health, Permissions, Registry, Sentinel, Engineering
    assert.equal((await apiJson(`${h.baseUrl}/v1/system/health`, { token: h.aliceToken })).status, 200);
    const badPerm = await apiJson(`${h.baseUrl}/v1/permissions/not_a_real_scope`, {
      method: "POST",
      token: h.aliceToken,
      body: { enabled: true },
    });
    assert.equal(badPerm.status, 400);
    const reg = await apiJson(`${h.baseUrl}/v1/uae/registry`, { token: h.aliceToken });
    assert.equal(reg.status, 200);
    assert.equal(reg.data.summary.total, 81);
    assert.equal(reg.data.summary.canonicalCount, 69);
    assert.equal(reg.data.summary.aliasCount, 12);
    assert.equal(reg.data.summary.byLevel.level1, 53);
    assert.equal(reg.data.summary.byLevel.level2, 28);
    assert.equal(reg.data.summary.byLevel.level3, 0);

    const eng = await apiJson(`${h.baseUrl}/v1/engineering/intelligence`, { token: h.aliceToken });
    assert.equal(eng.status, 200);
    const sentOn = await apiJson(`${h.baseUrl}/v1/ultron/sentinel?on=true`, { method: "POST", token: h.aliceToken });
    assert.equal(sentOn.status, 200);
    assert.equal(sentOn.data.sentinel, true);
    const bobPres = await apiJson(`${h.baseUrl}/v1/ultron/presence`, { token: h.bobToken });
    assert.equal(bobPres.status, 200);
    assert.equal(bobPres.data.sentinel, false); // User-isolated HUD look

    // 3. Legacy Approvals 404/cross-user/200/409
    const bobApproveAliceLegacy = await apiJson(`${h.baseUrl}/v1/approvals/leg-alice-1/approve`, {
      method: "POST",
      token: h.bobToken,
    });
    assert.equal(bobApproveAliceLegacy.status, 404);
    const aliceApproveLegacy = await apiJson(`${h.baseUrl}/v1/approvals/leg-alice-1/approve`, {
      method: "POST",
      token: h.aliceToken,
    });
    assert.equal(aliceApproveLegacy.status, 200);
    const aliceSecondApprove = await apiJson(`${h.baseUrl}/v1/approvals/leg-alice-1/approve`, {
      method: "POST",
      token: h.aliceToken,
    });
    assert.equal(aliceSecondApprove.status, 409);

    // 4. URDIE Realtime environment overlay, session ownership & blocked Level 3 verb
    const env = await apiJson(`${h.baseUrl}/v1/realtime/environment`, { token: h.aliceToken });
    assert.equal(env.status, 200);
    assert.equal(env.data.overlay.normalizedBounds.maxX, 1000);
    assert.equal(env.data.overlay.normalizedBounds.maxY, 1000);
    const sessCreate = await apiJson(`${h.baseUrl}/v1/realtime/sessions`, {
      method: "POST",
      token: h.aliceToken,
      body: { cursorMode: "virtual", screenAuthorized: true },
    });
    assert.equal(sessCreate.status, 201);
    const sessionId = sessCreate.data.session.sessionId as string;
    const bobAccessSession = await apiJson(`${h.baseUrl}/v1/realtime/sessions/${sessionId}`, { token: h.bobToken });
    assert.equal(bobAccessSession.status, 404);
    const badVerb = await apiJson(`${h.baseUrl}/v1/realtime/sessions/${sessionId}/actions`, {
      method: "POST",
      token: h.aliceToken,
      body: { verb: "click", x: 1500, y: 500 },
    });
    assert.equal(badVerb.status, 400);
    const stopSess = await apiJson(`${h.baseUrl}/v1/realtime/sessions/${sessionId}/stop`, {
      method: "POST",
      token: h.aliceToken,
      body: { reason: "test emergency stop" },
    });
    assert.equal(stopSess.status, 200);
  } finally {
    await h.close();
  }
});

test("Master Consolidation — Multilingual filler stripping, workspace prep & UAE planning", async () => {
  const h = await createConsolidatedHarness();
  try {
    // 1. Multilingual & conversational filler stripping across router & intent classifier
    const cmd1 = parseDesktopVoiceCommand("open youtube in chrome and play any tamil song no mor qns");
    assert(cmd1);
    assert.equal(cmd1.tool, "open_url");
    assert.equal(cmd1.args.service, "youtube");
    assert.equal(cmd1.args.autoplay, true);
    assert.equal(cmd1.args.query, "latest tamil hit songs");
    assert.equal(cmd1.args.browser, "chrome");
    assert(!String(cmd1.args.query).toLowerCase().includes("no mor qns"));

    const cmd2 = parseDesktopVoiceCommand("konjam play ilaiyaraaja hits machan");
    assert(cmd2);
    assert.equal(cmd2.tool, "open_url");
    assert.equal(cmd2.args.query, "ilaiyaraaja hits");

    const intent1 = classifyIntent("konjam play any tamil song machan");
    assert.equal(intent1.intent, "desktop_action");
    assert.equal(intent1.desktopCommand?.tool, "open_url");
    assert.equal(detectLanguage("konjam play any tamil song machan"), "ta-Latn");

    // 2. Compound workspace prep decomposition -> fast deterministic UAE steps
    const prepPlan = await apiJson(`${h.baseUrl}/v1/uae/plan`, {
      method: "POST",
      token: h.aliceToken,
      body: { goal: "prepare my workspace and open VS Code" },
    });
    assert.equal(prepPlan.status, 200);
    assert.deepEqual(
      prepPlan.data.steps.map((s: any) => s.toolId),
      ["eng_repo_status", "eng_list_files", "open_application"],
    );

    // 3. Orchestrator /v1/orchestrator/run cleanly delegates desktop tasks through UAE
    const orch = await apiJson(`${h.baseUrl}/v1/orchestrator/run`, {
      method: "POST",
      token: h.aliceToken,
      body: { request: "check repo status and open calculator" },
    });
    assert.equal(orch.status, 200);
    assert.equal(orch.data.status, "completed");
    assert(Array.isArray(orch.data.steps) && orch.data.steps.length >= 1);

    // 4. Skydive command strips fillers & rejects dangerous javascript: URLs
    const skyYt = await apiJson(`${h.baseUrl}/api/skydive/command`, {
      method: "POST",
      token: h.aliceToken,
      body: { transcript: "open youtube in chrome and play any tamil song no mor qns" },
    });
    assert.equal(skyYt.status, 200);
    assert.equal(skyYt.data.actions_taken?.[0]?.tool, "open_url");
    assert.equal(skyYt.data.actions_taken?.[0]?.args?.query, "latest tamil hit songs");
    assert.equal(skyYt.data.actions_taken?.[0]?.args?.browser, "chrome");

    const skyBadUrl = parseDesktopVoiceCommand("open javascript:alert(1)");
    assert.equal(skyBadUrl, null);
  } finally {
    await h.close();
  }
});

test("Master Consolidation — Pacing, barge-in steering, cross-app memory, overlay, retries & redacted audit", async () => {
  const h = await createConsolidatedHarness();
  try {
    // 1. Pacing control via /v1/uae/pacing and /v1/voice/turn
    const p1 = await apiJson(`${h.baseUrl}/v1/uae/pacing`, {
      method: "POST",
      token: h.aliceToken,
      body: { pacingMode: "deliberate" },
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.data.pacingMode, "deliberate");

    const voiceSpeed = await apiJson(`${h.baseUrl}/v1/voice/turn`, {
      method: "POST",
      token: h.aliceToken,
      body: { transcript: "switch to high speed mode", interactionMode: "voice" },
    });
    assert.equal(voiceSpeed.status, 200);
    assert.equal(voiceSpeed.data.detected_intent, "PACING_MODE_UPDATED");
    assert.equal(voiceSpeed.data.context.pacingMode, "high_speed");

    const waitTaskSettled = async (taskId: string) => {
      for (let i = 0; i < 60; i += 1) {
        const res = await apiJson(`${h.baseUrl}/v1/uae/tasks/${taskId}`, { token: h.aliceToken });
        const st = res.data.task?.status;
        if (st && st !== "queued" && st !== "running") return res.data;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Task ${taskId} did not settle in time`);
    };

    // 2. Bounded closed-loop retry (read-only retries up to 3 attempts max; mutating never auto-retries)
    // Use balanced mode so maxReadOnlyRetries = 2 -> max 3 total attempts
    await apiJson(`${h.baseUrl}/v1/uae/pacing`, {
      method: "POST",
      token: h.aliceToken,
      body: { pacingMode: "balanced" },
    });
    h.setTransientAgentFailCount(2); // Fails attempts 1 & 2, succeeds on attempt 3
    const retryTask = await apiJson(`${h.baseUrl}/v1/uae/tasks`, {
      method: "POST",
      token: h.aliceToken,
      body: {
        goal: "capture screen twice with bounded retries",
        autoStart: true,
        steps: [{ id: "s_cap", toolId: "capture_screen", label: "Observe screen", args: { mode: "full", maxWidth: 1024 } }],
      },
    });
    assert.equal(retryTask.status, 201);
    const settledRetry = await waitTaskSettled(retryTask.data.task.taskId);
    assert.equal(settledRetry.task.status, "completed");
    assert.equal(settledRetry.task.steps[0].attempts, 3);
    assert.equal(settledRetry.task.steps[0].recoveryAttempts.length, 2);

    // Mutating step MUST NOT auto-retry on transient failure
    h.setTransientAgentFailCount(1);
    const noRetryMutTask = await apiJson(`${h.baseUrl}/v1/uae/tasks`, {
      method: "POST",
      token: h.aliceToken,
      body: { goal: "open youtube in chrome and play arijit singh", autoStart: true },
    });
    assert.equal(noRetryMutTask.status, 201);
    const settledMut = await waitTaskSettled(noRetryMutTask.data.task.taskId);
    assert.equal(settledMut.task.status, "failed");
    assert.equal(settledMut.task.steps[0].attempts, 1);
    assert.equal(settledMut.task.steps[0].failureClass, "mutation_uncertain");
    h.setTransientAgentFailCount(0);

    // 3. Mid-task barge-in live steering cancels queued task cleanly
    const queuedTurn = await apiJson(`${h.baseUrl}/v1/voice/turn`, {
      method: "POST",
      token: h.aliceToken,
      body: { transcript: "prepare my workspace and open VS Code", autoStart: false },
    });
    assert.equal(queuedTurn.status, 200);
    const oldTaskId = queuedTurn.data.task_id as string;
    assert.equal(queuedTurn.data.execution_status, "queued");

    const bargeTurn = await apiJson(`${h.baseUrl}/v1/voice/turn`, {
      method: "POST",
      token: h.aliceToken,
      body: { transcript: "open calculator instead", autoStart: true },
    });
    assert.equal(bargeTurn.status, 200);
    assert.equal(bargeTurn.data.barge_in_redirected, true);
    const oldTaskState = h.uaeEngine.getTask(oldTaskId, h.aliceId);
    assert.equal(oldTaskState?.status, "cancelled");

    // 4. Visual overlay + Level 2 confirmation + Cross-app memory + Cross-user isolation
    const gatedTaskRes = await apiJson(`${h.baseUrl}/v1/uae/tasks`, {
      method: "POST",
      token: h.aliceToken,
      body: {
        goal: "click confirm button and create directory",
        autoStart: true,
        steps: [
          { id: "s_move", toolId: "move_mouse", label: "Move pointer to target", args: { x: 500, y: 250 } },
          {
            id: "s_mkdir",
            toolId: "make_directory",
            label: "Create temp workspace dir",
            args: { path: path.join(h.root, "notes_out") },
            dependsOn: ["s_move"],
          },
        ],
      },
    });
    assert.equal(gatedTaskRes.status, 201);
    const gatedTaskId = gatedTaskRes.data.task.taskId as string;
    const detailData = await waitTaskSettled(gatedTaskId);
    assert.equal(detailData.task.status, "awaiting_approval");
    assert.equal(detailData.task.needs_confirmation, true);
    assert.equal(detailData.overlay.normalizedBounds.maxX, 1000);
    assert.equal(detailData.overlay.pendingConfirmations.length, 1);
    assert(detailData.overlay.targetBoxes.some((b: any) => b.x === 500 && b.y === 250));

    // Bob cannot view or approve Alice's gated task
    assert.equal((await apiJson(`${h.baseUrl}/v1/uae/tasks/${gatedTaskId}`, { token: h.bobToken })).status, 404);
    const approvalId = detailData.task.pendingApprovals[0].id as string;
    const bobDecide = await apiJson(`${h.baseUrl}/v1/uae/tasks/${gatedTaskId}/approvals/${approvalId}/decide`, {
      method: "POST",
      token: h.bobToken,
      body: { decision: "approve" },
    });
    assert.equal(bobDecide.status, 404);

    const aliceDecide = await apiJson(`${h.baseUrl}/v1/uae/tasks/${gatedTaskId}/approvals/${approvalId}/decide`, {
      method: "POST",
      token: h.aliceToken,
      body: { decision: "approve" },
    });
    assert.equal(aliceDecide.status, 200);
    const aliceReplay = await apiJson(`${h.baseUrl}/v1/uae/tasks/${gatedTaskId}/approvals/${approvalId}/decide`, {
      method: "POST",
      token: h.aliceToken,
      body: { decision: "approve" },
    });
    assert.equal(aliceReplay.status, 409);
    await waitTaskSettled(gatedTaskId);

    // Context tracks visitedApps and crossAppMemory
    const uaeCtx = await apiJson(`${h.baseUrl}/v1/uae/context`, { token: h.aliceToken });
    assert.equal(uaeCtx.status, 200);
    assert(Array.isArray(uaeCtx.data.context.visitedApps) && uaeCtx.data.context.visitedApps.length >= 1);
    assert(Array.isArray(uaeCtx.data.context.crossAppMemory) && uaeCtx.data.context.crossAppMemory.length >= 1);
    assert.equal(uaeCtx.data.overlay.normalizedBounds.maxX, 1000);

    // 4b. Clipboard write/read updates crossAppMemory ('clipboard') & redacted preview
    const clipTask = await apiJson(`${h.baseUrl}/v1/uae/tasks`, {
      method: "POST",
      token: h.aliceToken,
      body: {
        goal: "clipboard sync",
        autoStart: true,
        steps: [
          {
            id: "step_clip_read",
            toolId: "clipboard_read",
            label: "Read clipboard",
            args: {},
          },
        ],
      },
    });
    assert.equal(clipTask.status, 201);
    await waitTaskSettled(clipTask.data.task.taskId);
    const clipCtx = await apiJson(`${h.baseUrl}/v1/uae/context`, { token: h.aliceToken });
    assert.equal(clipCtx.status, 200);
    assert(clipCtx.data.context.visitedApps.includes("clipboard"));

    // 5. Redacted action audit endpoint (no secrets leaked, user-isolated)
    h.reliabilityEngine.recordToolAction({
      userId: h.aliceId,
      taskId: gatedTaskId,
      stepId: "s_secret",
      toolId: "run_command",
      scope: "terminal.exec",
      riskLevel: 2,
      outcome: "failed",
      durationMs: 12,
      detail: "Failed using sk-1234567890abcdefghijklmnop Bearer topsecret.jwt.token",
      ts: Date.now(),
    });
    const auditAlice = await apiJson(`${h.baseUrl}/v1/reliability/audit`, { token: h.aliceToken });
    assert.equal(auditAlice.status, 200);
    assert.equal(auditAlice.data.redacted, true);
    assert(auditAlice.data.entries.length >= 2);
    const serialized = JSON.stringify(auditAlice.data.entries);
    assert(!serialized.includes("sk-1234567890"), "Raw OpenAI-style key leaked in audit");
    assert(!serialized.includes("topsecret.jwt.token"), "Raw Bearer token leaked in audit");

    const auditBob = await apiJson(`${h.baseUrl}/v1/reliability/audit`, { token: h.bobToken });
    assert.equal(auditBob.status, 200);
    assert.equal(auditBob.data.entries.length, 0);

    // 6. Disconnected agent honest failure (never returns fake success)
    h.setAgentOnline(false);
    const disconnTask = await apiJson(`${h.baseUrl}/v1/uae/tasks`, {
      method: "POST",
      token: h.aliceToken,
      body: { goal: "open firefox", autoStart: true },
    });
    assert.equal(disconnTask.status, 201);
    const settledDisconn = await waitTaskSettled(disconnTask.data.task.taskId);
    assert.equal(settledDisconn.task.status, "failed");
    assert.equal(settledDisconn.task.steps[0].failureClass, "agent_disconnected");

    const relHealth = await apiJson(`${h.baseUrl}/v1/reliability/health`, { token: h.aliceToken });
    assert.equal(relHealth.status, 200);
    const red = await apiJson(`${h.baseUrl}/v1/readiness/report`, { token: h.aliceToken });
    assert.equal(red.status, 200);
    const redEval = await apiJson(`${h.baseUrl}/v1/readiness/evaluate`, {
      method: "POST",
      token: h.aliceToken,
      body: { probeProviders: false },
    });
    assert.equal(redEval.status, 200);
    const companionStatus = await apiJson(`${h.baseUrl}/v1/companion/status`, { token: h.aliceToken });
    assert.equal(companionStatus.status, 200);
  } finally {
    await h.close();
  }
});
