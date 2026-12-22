import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { UniversalToolRegistry } from "./universalToolRegistry.ts";
import { UniversalActionEngine } from "./universalActionEngine.ts";
import { PermissionManager } from "./permissionManager.ts";
import { TerminalExecutor } from "./terminalExecutor.ts";
import { PersistentMemoryStore } from "./memoryStore.ts";
import { AuditLogger, SessionAuthManager } from "./security.ts";
import { ReliabilityEngine } from "./reliabilityEngine.ts";
import { ReadinessEngine } from "./readinessEngine.ts";
import { VoiceIntelligenceBridge } from "./voiceIntelligenceBridge.ts";
import { createVoiceBridgeRouter } from "./voiceRouter.ts";
import { createCompanionRuntime } from "./companionRouter.ts";
import { createUaeRouter } from "./uaeRouter.ts";
import { parseVoiceControlCommand } from "./voiceCommandRouter.ts";

function makeUvibFixture(opts?: {
  desktopFail?: boolean;
  localAgentConnected?: boolean;
  geminiProbe?: () => Promise<{ ok: boolean; statusCode?: number; latencyMs?: number; cooling?: boolean; error?: string }>;
  nvidiaProbe?: () => Promise<{ ok: boolean; statusCode?: number; latencyMs?: number; cooling?: boolean; error?: string }>;
  geminiCooling?: boolean;
  nvidiaCooling?: boolean;
  geminiConfigured?: boolean;
  nvidiaConfigured?: boolean;
  ollamaUrl?: string;
  omniRouteUrl?: string;
  onStopSpeech?: (userId: string, reason: string) => void;
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-uvib-"));
  const auditLogger = new AuditLogger({ persistPath: null });
  const permissionManager = new PermissionManager({ persistPath: null, auditLogger });
  const terminalExecutor = new TerminalExecutor({ allowedRoots: [root], permissionManager, auditLogger });
  const memoryStore = new PersistentMemoryStore({ persistPath: null });
  const registry = new UniversalToolRegistry();
  const desktopCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];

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
      if (opts?.desktopFail) {
        return { ok: false, executed: false, verified: false, detail: "Local Linux Agent is not connected." };
      }
      if (tool === "create_file" && typeof args.path === "string") {
        const dest = path.join(root, path.basename(args.path));
        fs.writeFileSync(dest, String(args.content || ""), "utf8");
        return { ok: true, executed: true, verified: true, detail: `Created ${dest}`, data: { path: dest } };
      }
      return { ok: true, executed: true, verified: true, detail: `Executed ${tool}`, data: { tool, args } };
    },
    getVisualObservation: () => ({
      summary: "Ubuntu GNOME Wayland desktop",
      hasFreshFrame: Boolean(opts?.localAgentConnected),
      hasOcr: false,
      activeWindow: "VS Code",
    }),
  });

  const reliabilityEngine = new ReliabilityEngine({
    uaeEngine,
    permissionManager,
    memoryStore,
    auditLogger,
    workspaceRoot: root,
    isLocalAgentConnected: () => Boolean(opts?.localAgentConnected),
    getProviderHealth: () => ({
      geminiConfigured: opts?.geminiConfigured ?? true,
      nvidiaConfigured: opts?.nvidiaConfigured ?? true,
      ollamaReachable: false,
      omniRouteReachable: false,
    }),
    getActiveTerminalJobs: (uid) => terminalExecutor.listJobs({ userId: uid }).active.length,
    checkYdotoolSocket: () => ({ exists: Boolean(opts?.localAgentConnected), path: "/run/openultron-ydotoold/1000.sock" }),
  });

  const readinessEngine = new ReadinessEngine({
    uaeEngine,
    reliabilityEngine,
    permissionManager,
    memoryStore,
    workspaceRoot: root,
    isLocalAgentConnected: () => Boolean(opts?.localAgentConnected),
    getScreenStatus: () => ({ hasFreshFrame: Boolean(opts?.localAgentConnected), hasOcr: false, hasAccessibility: false }),
    getActiveTerminalJobs: (uid) => terminalExecutor.listJobs({ userId: uid }).active.length,
    getProviderConfig: () => ({
      geminiConfigured: opts?.geminiConfigured ?? true,
      nvidiaConfigured: opts?.nvidiaConfigured ?? true,
      ollamaUrl: opts?.ollamaUrl ?? "",
      omniRouteUrl: opts?.omniRouteUrl ?? "",
      geminiCooling: opts?.geminiCooling ?? false,
      nvidiaCooling: opts?.nvidiaCooling ?? false,
    }),
    probeGemini: opts?.geminiProbe,
    probeNvidia: opts?.nvidiaProbe,
    probeOllama: async () => ({ reachable: false }),
    probeOmniRoute: async () => ({ reachable: false }),
  });

  reliabilityEngine.setProviderDiagnosticsGetter(() => readinessEngine.getLastProviderDiagnostics());

  const conversationCalls: string[] = [];
  const voiceBridge = new VoiceIntelligenceBridge({
    uaeEngine,
    reliabilityEngine,
    readinessEngine,
    transcriptDedupWindowMs: 4000,
    interruptedMutationGuardMs: 60_000,
    onStopSpeech: (userId, reason) => {
      opts?.onStopSpeech?.(userId, reason);
    },
    getActiveApplicationContext: () => "VS Code",
    runConversation: async ({ transcript, language }) => {
      conversationCalls.push(transcript);
      const reply =
        language === "ta-IN"
          ? "வணக்கம்! நான் உதவத் தயாராக இருக்கிறேன்."
          : language === "ta-Latn"
            ? "Naan ready ah irukken, sollunga."
            : "Hello! How can I help you today?";
      return { text: reply, provider: "gemini", model: "gemini-3.5-flash-lite" };
    },
  });

  return {
    root,
    auditLogger,
    permissionManager,
    terminalExecutor,
    memoryStore,
    uaeEngine,
    reliabilityEngine,
    readinessEngine,
    voiceBridge,
    desktopCalls,
    conversationCalls,
    cleanup: () => {
      terminalExecutor.cancelAllForUser();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

async function startTestApp(fx: ReturnType<typeof makeUvibFixture>) {
  const auth = new SessionAuthManager({ persistPath: null, requireAuth: true });
  const alice = await auth.setupFirstAdmin({ username: "alice", password: "StrongAlicePassword!1", displayName: "Alice" });
  const bobCreated = await auth.createUser({ username: "bob", password: "StrongBobPassword!1", role: "user" });
  const bobLogin = await auth.login("bob", "StrongBobPassword!1");

  const app = express();
  app.use(express.json());
  app.use("/v1", auth.middleware);

  const getUserId = (req: express.Request) => (req as express.Request & { userId?: string }).userId || "local-default";

  app.use("/v1/voice", createVoiceBridgeRouter({ bridge: fx.voiceBridge, getUserId }));
  app.use(
    "/v1/uae",
    createUaeRouter({
      engine: fx.uaeEngine,
      permissionManager: fx.permissionManager,
      getUserId,
    }),
  );

  let interruptGen = 0;
  const companion = createCompanionRuntime({
    memoryDir: fx.root,
    getInterruptGeneration: () => interruptGen,
    bumpInterruptGeneration: () => ++interruptGen,
    getUserId,
    memoryStore: fx.memoryStore,
    auditLogger: fx.auditLogger,
  });
  companion.setVoiceBridge(fx.voiceBridge);
  app.use("/v1/companion", companion.router);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

  return {
    baseUrl,
    aliceToken: alice.token!,
    aliceId: alice.user!.userId,
    bobToken: bobLogin.token!,
    bobId: bobCreated.user!.userId,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("UVIB preserves English, Tamil, and Tanglish ordinary conversation without UAE handoff", async () => {
  const fx = makeUvibFixture();
  try {
    const en = await fx.voiceBridge.processTurn({
      userId: "alice",
      transcript: "Explain what a mutex is in operating systems",
    });
    assert.equal(en.routing_target, "conversation");
    assert.equal(en.task_id, null);
    assert.equal(en.detected_language, "en-IN");

    const ta = await fx.voiceBridge.processTurn({
      userId: "alice",
      transcript: "வணக்கம், நீங்கள் எப்படி இருக்கிறீர்கள்?",
    });
    assert.equal(ta.routing_target, "conversation");
    assert.equal(ta.task_id, null);
    assert.equal(ta.detected_language, "ta-IN");

    const tanglish = await fx.voiceBridge.processTurn({
      userId: "alice",
      transcript: "Nalla irukken, innaiku weather epdi irukku sollunga",
    });
    assert.equal(tanglish.routing_target, "conversation");
    assert.equal(tanglish.task_id, null);
    assert.equal(tanglish.detected_language, "ta-Latn");

    assert.equal(fx.uaeEngine.listTasks("alice", 20).length, 0);
    assert.equal(fx.conversationCalls.length, 3);
  } finally {
    fx.cleanup();
  }
});

test("UVIB hands off multi-step request through /v1/companion/chat/stream and /v1/companion/voice-command with Level 2 approval and verified completion", async () => {
  const fx = makeUvibFixture({ localAgentConnected: true });
  const srv = await startTestApp(fx);
  try {
    // 1. Multi-step natural-language request via /v1/companion/chat/stream SSE
    const streamRes = await fetch(`${srv.baseUrl}/v1/companion/chat/stream`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${srv.aliceToken}`,
      },
      body: JSON.stringify({
        messages: [
          {
            role: "user",
            content: "Find a Python tutorial on YouTube, open VS Code and create a learning notes file about it",
          },
        ],
        language: "en-IN",
        provider: "auto",
      }),
    });
    assert.equal(streamRes.status, 200);
    const sseText = await streamRes.text();
    assert.ok(sseText.includes('"uaeHandoff":true'));

    const events = sseText
      .split("\n\n")
      .map((line) => line.replace(/^data:\s*/, "").trim())
      .filter((s) => Boolean(s) && s !== "[DONE]")
      .map((jsonStr) => JSON.parse(jsonStr));
    const handoffEvent = events.find((e) => e.uaeHandoff && e.unified);
    assert.ok(handoffEvent, "Expected uaeHandoff unified payload in companion SSE stream");
    assert.equal(handoffEvent.unified.routing_target, "uae");
    assert.ok(handoffEvent.unified.task_id);
    assert.equal(handoffEvent.unified.permission_status, "approval_required");
    assert.ok(Array.isArray(handoffEvent.unified.plan) && handoffEvent.unified.plan.length === 4);

    // 2. Voice follow-up approval completes the paused Level 2 step with verified result
    const approveRes = await fetch(`${srv.baseUrl}/v1/voice/turn`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${srv.aliceToken}`,
      },
      body: JSON.stringify({
        transcript: "Yes, proceed",
        conversationId: handoffEvent.unified.conversationId,
      }),
    });
    assert.equal(approveRes.status, 200);
    const approved = await approveRes.json();
    assert.equal(approved.routing_target, "approval");
    assert.equal(approved.permission_status, "approved");
    assert.equal(approved.verification_status, "verified");
    assert.equal(approved.execution_status, "completed");

    // 3. Multi-step Tanglish command via /v1/companion/voice-command hands off to UAE cleanly
    const vcRes = await fetch(`${srv.baseUrl}/v1/companion/voice-command`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${srv.aliceToken}`,
      },
      body: JSON.stringify({
        command: "En project open panni tests run pannu",
        language: "ta-Latn",
      }),
    });
    assert.equal(vcRes.status, 200);
    const vcData = await vcRes.json();
    assert.equal(vcData.matched, true);
    assert.equal(vcData.routing_target, "uae");
    assert.ok(vcData.task_id);
    assert.ok(vcData.unified);
  } finally {
    await srv.close();
    fx.cleanup();
  }
});

test("UVIB handles EN/Tamil/Tanglish reliability voice commands, respects approval boundaries, and speaks honestly", async () => {
  const fx = makeUvibFixture({ desktopFail: true, localAgentConnected: false });
  const srv = await startTestApp(fx);
  try {
    // Trigger a failing task for Alice first
    const failed = fx.uaeEngine.createTask({
      userId: srv.aliceId,
      goal: "Check stats",
      autoStart: false,
      explicitSteps: [{ id: "s1", toolId: "get_system_stats", label: "System stats", args: {} }],
    });
    assert.equal(failed.ok, true);
    if (failed.ok) {
      await fx.uaeEngine.runTask(failed.task.taskId, srv.aliceId);
    }

    // 1. "Ultron, check your health."
    const healthRes = await fx.voiceBridge.processTurn({
      userId: srv.aliceId,
      transcript: "Ultron, check your health.",
    });
    assert.equal(healthRes.routing_target, "reliability");
    assert.equal(healthRes.detected_intent, "RELIABILITY_COMMAND");
    assert.ok(healthRes.health);

    // 2. "Why did the previous task fail?" + Tamil equivalent
    const diagEn = await fx.voiceBridge.processTurn({
      userId: srv.aliceId,
      transcript: "Why did the previous task fail?",
    });
    assert.equal(diagEn.routing_target, "reliability");
    assert.equal(diagEn.detected_intent, "RELIABILITY_COMMAND");
    assert.ok(diagEn.task_id);

    const diagTa = await fx.voiceBridge.processTurn({
      userId: srv.aliceId,
      transcript: "இந்த task ஏன் fail ஆச்சு?",
    });
    assert.equal(diagTa.routing_target, "reliability");
    assert.equal(diagTa.detected_language, "ta-IN");

    // 3. Recovery of a mutating task NEVER bypasses Level 2 approval
    const mutTask = fx.uaeEngine.createTask({
      userId: srv.aliceId,
      goal: "Write file cleanly",
      autoStart: false,
      explicitSteps: [
        { id: "m1", toolId: "create_file", label: "Create note", args: { path: "note.md", content: "hi" }, mutating: true },
      ],
    });
    assert.equal(mutTask.ok, true);
    if (mutTask.ok) {
      await fx.uaeEngine.runTask(mutTask.task.taskId, srv.aliceId);
      const recRes = await fx.voiceBridge.processTurn({
        userId: srv.aliceId,
        transcript: "Recover from the last error.",
      });
      assert.equal(recRes.routing_target, "reliability");
      assert.equal(recRes.permission_status, "approval_required");
      assert.notEqual(recRes.verification_status, "verified");
    }

    // 4. Tamil rollback & stop commands parse accurately
    const rbTa = await fx.voiceBridge.processTurn({
      userId: srv.aliceId,
      transcript: "Undo the last reversible change.",
    });
    assert.equal(rbTa.detected_intent, "RELIABILITY_COMMAND");

    assert.equal(parseVoiceControlCommand("நடக்கிற வேலையை நிறுத்து.")?.kind, "stop_task");
    assert.equal(parseVoiceControlCommand("Stop speech")?.kind, "stop_speech");
  } finally {
    await srv.close();
    fx.cleanup();
  }
});

test("UVIB enforces voice interruption, stop speech, emergency stop, duplicate suppression, and interrupted-mutation guard", async () => {
  let stoppedSpeechCount = 0;
  const fx = makeUvibFixture({
    localAgentConnected: true,
    onStopSpeech: () => {
      stoppedSpeechCount += 1;
    },
  });
  try {
    // 1. Stop speech
    const mute = await fx.voiceBridge.processTurn({
      userId: "alice",
      transcript: "Stop speech",
    });
    assert.equal(mute.routing_target, "interrupt");
    assert.equal(mute.stop_speech, true);
    assert.equal(stoppedSpeechCount, 1);

    // 2. Mutating multi-step workflow (create file pauses at L2 approval) -> Duplicate transcript suppressed
    const mutGoal = "Find a Python tutorial on YouTube, open VS Code and create a learning notes file about it";
    const first = await fx.voiceBridge.processTurn({
      userId: "alice",
      transcript: mutGoal,
    });
    assert.equal(first.routing_target, "uae");
    assert.equal(first.permission_status, "approval_required");

    const dup = await fx.voiceBridge.processTurn({
      userId: "alice",
      transcript: mutGoal,
    });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.task_id, first.task_id);

    // 3. Stop current task -> Interrupted mutating transcript guard prevents stale replay within guard window
    const stopped = await fx.voiceBridge.processTurn({
      userId: "alice",
      transcript: "நடக்கிற வேலையை நிறுத்து.",
    });
    assert.equal(stopped.stop_speech, true);

    const replay = await fx.voiceBridge.processTurn({
      userId: "alice",
      transcript: mutGoal,
    });
    assert.ok(replay.suppressedReason);
    assert.equal(replay.task_id, first.task_id);

    // 4. Emergency stop cancels everything cleanly
    const estop = await fx.voiceBridge.processTurn({
      userId: "alice",
      transcript: "Stop everything",
    });
    assert.equal(estop.routing_target, "interrupt");
    assert.equal(estop.stop_speech, true);
  } finally {
    fx.cleanup();
  }
});

test("UVIB enforces HTTP auth (401) and strict cross-user context isolation (404)", async () => {
  const fx = makeUvibFixture({ localAgentConnected: true });
  const srv = await startTestApp(fx);
  try {
    // Unauthenticated rejected
    const unauth = await fetch(`${srv.baseUrl}/v1/voice/context`);
    assert.equal(unauth.status, 401);

    // Alice starts a conversation
    const aliceTurn = await fetch(`${srv.baseUrl}/v1/voice/turn`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${srv.aliceToken}`,
      },
      body: JSON.stringify({ transcript: "Hello Ultron" }),
    });
    assert.equal(aliceTurn.status, 200);
    const aliceData = await aliceTurn.json();
    const aliceCid = aliceData.conversationId;
    assert.ok(aliceCid);

    // Bob cannot read Alice's conversation context -> 404
    const bobLeak = await fetch(`${srv.baseUrl}/v1/voice/context?conversationId=${encodeURIComponent(aliceCid)}`, {
      headers: { Authorization: `Bearer ${srv.bobToken}` },
    });
    assert.equal(bobLeak.status, 404);

    // Alice can read her own context -> 200
    const aliceOk = await fetch(`${srv.baseUrl}/v1/voice/context?conversationId=${encodeURIComponent(aliceCid)}`, {
      headers: { Authorization: `Bearer ${srv.aliceToken}` },
    });
    assert.equal(aliceOk.status, 200);
    const ctxJson = await aliceOk.json();
    assert.equal(ctxJson.context.userId, srv.aliceId);
  } finally {
    await srv.close();
    fx.cleanup();
  }
});

test("UVIB hard-blocks Level 3 commands and distinguishes configured vs authenticated vs degraded vs unavailable vs not_configured provider health", async () => {
  // 1. Key configured ONLY (no live metadata probe) -> configured / PARTIALLY_READY / DEGRADED (never HEALTHY!)
  const fxConfigured = makeUvibFixture({
    geminiConfigured: true,
    nvidiaConfigured: false,
    ollamaUrl: "",
    omniRouteUrl: "",
  });
  try {
    const blocked = await fxConfigured.voiceBridge.processTurn({
      userId: "alice",
      transcript: "sudo rm -rf /",
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.permission_status, "denied");
    assert.equal(blocked.execution_status, "blocked");
    assert.equal(blocked.verification_status, "failed");

    const diagConfigured = await fxConfigured.readinessEngine.runProviderDiagnostics({ liveMetadataProbe: false });
    const gemConf = diagConfigured.find((d) => d.provider === "gemini");
    const ollConf = diagConfigured.find((d) => d.provider === "ollama");
    const omniConf = diagConfigured.find((d) => d.provider === "omniroute");
    assert.equal(gemConf?.state, "configured");
    assert.equal(ollConf?.state, "not_configured");
    assert.equal(omniConf?.state, "not_configured");

    const relHealthConf = fxConfigured.reliabilityEngine.runDiagnostics("alice");
    const aiCompConf = relHealthConf.components.find((c) => c.component === "ai_providers");
    assert.equal(aiCompConf?.status, "DEGRADED");
  } finally {
    fxConfigured.cleanup();
  }

  // 2. Live metadata probe: 200 -> authenticated/HEALTHY; 429 -> degraded; 401 -> unavailable
  const fxAuth = makeUvibFixture({
    geminiConfigured: true,
    nvidiaConfigured: true,
    geminiProbe: async () => ({ ok: true, statusCode: 200, latencyMs: 12 }),
    nvidiaProbe: async () => ({ ok: false, statusCode: 429, latencyMs: 15, error: "NVIDIA HTTP 429 rate-limited" }),
  });
  try {
    const diagAuth = await fxAuth.readinessEngine.runProviderDiagnostics({ liveMetadataProbe: true });
    assert.equal(diagAuth.find((d) => d.provider === "gemini")?.state, "authenticated");
    assert.equal(diagAuth.find((d) => d.provider === "nvidia")?.state, "degraded");

    const relAuth = fxAuth.reliabilityEngine.runDiagnostics("alice");
    assert.equal(relAuth.components.find((c) => c.component === "ai_providers")?.status, "HEALTHY");
  } finally {
    fxAuth.cleanup();
  }

  const fxUnavail = makeUvibFixture({
    geminiConfigured: true,
    nvidiaConfigured: false,
    geminiProbe: async () => ({ ok: false, statusCode: 401, latencyMs: 10, error: "Unauthorized" }),
  });
  try {
    const diagFail = await fxUnavail.readinessEngine.runProviderDiagnostics({ liveMetadataProbe: true });
    assert.equal(diagFail.find((d) => d.provider === "gemini")?.state, "unavailable");
    const relFail = fxUnavail.reliabilityEngine.runDiagnostics("alice");
    assert.equal(relFail.components.find((c) => c.component === "ai_providers")?.status, "UNAVAILABLE");
  } finally {
    fxUnavail.cleanup();
  }
});
