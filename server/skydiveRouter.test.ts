import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createCompanionRuntime } from "./companionRouter.ts";
import { createSkydiveRouter } from "./skydiveRouter.ts";
import { AuditLogger } from "./security.ts";

process.env.ULTRON_DISABLE_PERSISTED_PAIRING = "1";

async function createTestServer(opts?: {
  visionAgentUrl?: string;
  visionAgentToken?: string;
  visionFetchTimeoutMs?: number;
}): Promise<{ server: Server; base: string }> {
  const auditLogger = new AuditLogger();
  let generation = 1;
  const companion = createCompanionRuntime({
    getInterruptGeneration: () => generation,
    bumpInterruptGeneration: () => {
      generation += 1;
      return generation;
    },
    recordUltronAction: () => {},
  });
  const skydive = createSkydiveRouter({
    companion,
    auditLogger,
    getUserId: () => "test-user",
    visionAgentUrl: opts?.visionAgentUrl,
    visionAgentToken: opts?.visionAgentToken,
    visionFetchTimeoutMs: opts?.visionFetchTimeoutMs,
  });
  const app = express();
  app.use(express.json());
  app.use("/v1/companion", companion.router);
  app.use("/api/skydive", skydive.router);

  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  return { server, base: `http://127.0.0.1:${port}` };
}

test("Skydive status starts dormant and toggle activates/deactivates cleanly", async () => {
  const { server, base } = await createTestServer();

  try {
    const initRes = await fetch(`${base}/api/skydive/status`);
    assert.equal(initRes.status, 200);
    const initJson = (await initRes.json()) as { active: boolean; status: string };
    assert.equal(initJson.active, false);
    assert.equal(initJson.status, "idle");

    const onRes = await fetch(`${base}/api/skydive/toggle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ active: true, active_window: "Visual Studio Code" }),
    });
    assert.equal(onRes.status, 200);
    const onJson = (await onRes.json()) as { active: boolean; status: string; active_window: string };
    assert.equal(onJson.active, true);
    assert.equal(onJson.status, "listening");
    assert.equal(onJson.active_window, "Visual Studio Code");

    const exitRes = await fetch(`${base}/api/skydive/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        transcript: "exit skydive",
        active_window: "Visual Studio Code",
        include_screen: false,
        conversation_id: "sky-1",
      }),
    });
    assert.equal(exitRes.status, 200);
    const exitJson = (await exitRes.json()) as { exit_skydive?: boolean; target_app: string };
    assert.equal(exitJson.exit_skydive, true);
    assert.equal(exitJson.target_app, "Visual Studio Code");

    const afterRes = await fetch(`${base}/api/skydive/status`);
    const afterJson = (await afterRes.json()) as { active: boolean };
    assert.equal(afterJson.active, false);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Skydive command enforces confirmation gate on destructive actions and resolves voice cancel", async () => {
  const { server, base } = await createTestServer();

  try {
    const cmdRes = await fetch(`${base}/api/skydive/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        transcript: "shutdown computer now",
        active_window: "GNOME Terminal",
        include_screen: false,
        conversation_id: "sky-2",
      }),
    });
    assert.equal(cmdRes.status, 200);
    const cmdJson = (await cmdRes.json()) as {
      needs_confirmation: boolean;
      target_app: string;
      pending_approval?: { id: string; tool: string };
    };
    assert.equal(cmdJson.needs_confirmation, true);
    assert.equal(cmdJson.target_app, "GNOME Terminal");
    assert.equal(cmdJson.pending_approval?.tool, "system_power");

    // Cancel via voice transcript
    const cancelRes = await fetch(`${base}/api/skydive/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        transcript: "cancel",
        active_window: "GNOME Terminal",
        include_screen: false,
        conversation_id: "sky-2",
      }),
    });
    assert.equal(cancelRes.status, 200);
    const cancelJson = (await cancelRes.json()) as {
      needs_confirmation: boolean;
      stage: string;
      actions_taken: Array<{ status: string }>;
    };
    assert.equal(cancelJson.needs_confirmation, false);
    assert.equal(cancelJson.stage, "cancelled");
    assert.equal(cancelJson.actions_taken[0]?.status, "skipped");
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Skydive conversational continuation preserves active_window without error when offline", async () => {
  const { server, base } = await createTestServer();

  try {
    const res = await fetch(`${base}/api/skydive/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        transcript: "continue writing the unit test in this buffer",
        active_window: "Cursor — skydive_routes.py",
        include_screen: false,
        conversation_id: "sky-3",
      }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      ok: boolean;
      reply_text: string;
      target_app: string;
      needs_confirmation: boolean;
    };
    assert.equal(json.ok, true);
    assert.equal(json.target_app, "Cursor — skydive_routes.py");
    assert.equal(json.needs_confirmation, false);
    assert.ok(json.reply_text.length > 0);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Skydive include_screen=true fetches local agent /vision/capture OCR & active window and enforces confirmation on sensitive clicks", async () => {
  let visionHits = 0;
  const mockAgent = http.createServer((req, res) => {
    if (req.url?.startsWith("/vision/capture")) {
      visionHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          active_window: "Mozilla Firefox — Checkout",
          ocr_available: true,
          ocr_text: "Error 422: Missing tax ID field\n[Submit Order]",
          imageDataUrl: "data:image/png;base64,iVBORw0KGgo=",
          frame_sha256: "abc123",
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mockAgent.listen(0, "127.0.0.1", () => resolve()));
  const agentPort = (mockAgent.address() as AddressInfo).port;

  const auditLogger = new AuditLogger();
  let generation = 1;
  const companion = createCompanionRuntime({
    getInterruptGeneration: () => generation,
    bumpInterruptGeneration: () => ++generation,
  });

  let capturedStreamArgs: { screenContext?: string; activeWindowHint?: string | null; includeScreenContext?: boolean } | null = null;
  companion.streamConversation = async (params) => {
    capturedStreamArgs = {
      screenContext: params.screenContext,
      activeWindowHint: params.activeWindowHint,
      includeScreenContext: params.includeScreenContext,
    };
    const msg = `Detected screen error in ${params.activeWindowHint}: ${params.screenContext}`;
    params.onDelta(msg);
    return { provider: "nvidia", model: "nvidia/nemotron-3.5-lightning-30b-a3b" };
  };

  const skydive = createSkydiveRouter({
    companion,
    auditLogger,
    getUserId: () => "test-user",
    visionAgentUrl: `http://127.0.0.1:${agentPort}`,
    visionAgentToken: "test-token",
    visionFetchTimeoutMs: 1500,
  });
  const app = express();
  app.use(express.json());
  app.use("/v1/companion", companion.router);
  app.use("/api/skydive", skydive.router);
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const res = await fetch(`${base}/api/skydive/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        transcript: "read the error in this window",
        include_screen: true,
        conversation_id: "sky-vision-1",
      }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      ok: boolean;
      target_app: string;
      reply_text: string;
      screen_captured?: boolean;
      needs_confirmation: boolean;
      actions_taken: Array<{ tool: string; status: string }>;
    };
    assert.equal(json.ok, true);
    assert.equal(visionHits, 1);
    assert.equal(json.screen_captured, true);
    assert.equal(json.target_app, "Mozilla Firefox — Checkout");
    assert.equal(json.needs_confirmation, false);
    assert.equal(capturedStreamArgs?.includeScreenContext, true);
    assert.equal(capturedStreamArgs?.activeWindowHint, "Mozilla Firefox — Checkout");
    assert.ok(capturedStreamArgs?.screenContext?.includes("Missing tax ID field"));
    assert.ok(json.actions_taken.some((a) => a.tool === "vision_capture" && a.status === "executed"));
    assert.ok(json.reply_text.includes("Missing tax ID field"));

    // Sensitive click command with include_screen=true must still require explicit confirmation
    const clickRes = await fetch(`${base}/api/skydive/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        transcript: "click the submit button",
        include_screen: true,
        active_window: "Mozilla Firefox — Checkout",
        conversation_id: "sky-vision-1",
      }),
    });
    assert.equal(clickRes.status, 200);
    const clickJson = (await clickRes.json()) as {
      needs_confirmation: boolean;
      pending_approval?: { tool: string };
    };
    assert.equal(clickJson.needs_confirmation, true);
    assert.equal(clickJson.pending_approval?.tool, "click_element");
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    mockAgent.closeAllConnections?.();
    await new Promise<void>((resolve) => mockAgent.close(() => resolve()));
  }
});

test("Skydive include_screen=true degrades gracefully when local agent is unreachable and /v1/companion/status reports NVIDIA Slot 1 fast", async () => {
  const closedPort = await new Promise<number>((resolve) => {
    const tmp = http.createServer();
    tmp.listen(0, "127.0.0.1", () => {
      const port = (tmp.address() as AddressInfo).port;
      tmp.close(() => resolve(port));
    });
  });

  const prevNvidia1 = process.env.NVIDIA_API_KEY_1;
  const prevNvidiaLegacy = process.env["NVIDIABuild-Autogen-11"];
  const prevGemini = process.env.GEMINI_API_KEY;
  const prevGoogle = process.env.GOOGLE_API_KEY;
  process.env.NVIDIA_API_KEY_1 = "nvapi-test-key-0123456789abcdef0123456789";
  delete process.env["NVIDIABuild-Autogen-11"];
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;

  const { server, base } = await createTestServer({
    visionAgentUrl: `http://127.0.0.1:${closedPort}`,
    visionFetchTimeoutMs: 500,
  });

  try {
    const started = Date.now();
    const statusRes = await fetch(`${base}/v1/companion/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as {
      activeProvider: string;
      nvidia?: { configured: boolean; activeKeySlot: string };
    };
    assert.equal(statusJson.nvidia?.configured, true);
    assert.equal(statusJson.nvidia?.activeKeySlot, "primary");
    assert.equal(statusJson.activeProvider, "NVIDIA Slot 1");
    assert.ok(Date.now() - started < 2500);

    const cmdRes = await fetch(`${base}/api/skydive/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        transcript: "summarize this window",
        active_window: "GNOME Terminal",
        include_screen: true,
        conversation_id: "sky-offline-screen",
      }),
    });
    assert.equal(cmdRes.status, 200);
    const cmdJson = (await cmdRes.json()) as {
      ok: boolean;
      reply_text: string;
      screen_captured?: boolean;
      needs_confirmation: boolean;
    };
    assert.equal(cmdJson.ok, true);
    assert.equal(cmdJson.screen_captured, false);
    assert.equal(cmdJson.needs_confirmation, false);
    assert.ok(cmdJson.reply_text.length > 0);
  } finally {
    if (prevNvidia1 === undefined) delete process.env.NVIDIA_API_KEY_1;
    else process.env.NVIDIA_API_KEY_1 = prevNvidia1;
    if (prevNvidiaLegacy === undefined) delete process.env["NVIDIABuild-Autogen-11"];
    else process.env["NVIDIABuild-Autogen-11"] = prevNvidiaLegacy;
    if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGemini;
    if (prevGoogle === undefined) delete process.env.GOOGLE_API_KEY;
    else process.env.GOOGLE_API_KEY = prevGoogle;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Skydive routes open github, open vs code, open calculator, and YouTube autoplay directly to /v1/execute", async () => {
  const executedCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const mockAgent = http.createServer((req, res) => {
    if (req.url === "/v1/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, platform: "linux", desktop_session: "wayland" }));
      return;
    }
    if (req.url === "/v1/capabilities") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, allowlisted_operations: ["open_url", "open_application"] }));
      return;
    }
    if (req.url === "/v1/execute" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        const parsed = JSON.parse(body) as { tool: string; args: Record<string, unknown> };
        executedCalls.push(parsed);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          verified: true,
          message: `Executed ${parsed.tool}`,
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mockAgent.listen(0, "127.0.0.1", () => resolve()));
  const agentPort = (mockAgent.address() as AddressInfo).port;
  const { server, base } = await createTestServer();

  try {
    const pairRes = await fetch(`${base}/v1/companion/agent/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: `http://127.0.0.1:${agentPort}`,
        token: "test-skydive-pairing-token-1234",
      }),
    });
    assert.equal(pairRes.status, 200);

    for (const [transcript, expectedTool] of [
      ["open github", "open_url"],
      ["open vs code", "open_application"],
      ["open calculator", "open_application"],
      ["play tamil song aeroplane from scene", "open_url"],
    ] as const) {
      const res = await fetch(`${base}/api/skydive/command`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transcript,
          active_window: "GNOME Shell",
          include_screen: false,
          conversation_id: "sky-open-test",
        }),
      });
      assert.equal(res.status, 200);
      const json = (await res.json()) as {
        ok: boolean;
        needs_confirmation: boolean;
        actions_taken: Array<{ tool: string; status: string }>;
      };
      assert.equal(json.ok, true, `Expected ok=true for "${transcript}"`);
      assert.equal(json.needs_confirmation, false);
      assert.equal(json.actions_taken[0]?.tool, expectedTool);
      assert.equal(json.actions_taken[0]?.status, "executed");
    }

    const actionCalls = executedCalls.filter((c) => c.tool !== "list_windows");
    assert.equal(actionCalls.length, 4);
    assert.equal(actionCalls[0].args.url, "https://github.com/");
    assert.equal(actionCalls[1].args.app, "code");
    assert.equal(actionCalls[2].args.app, "gnome-calculator");
    assert.equal(actionCalls[3].args.service, "youtube");
    assert.equal(actionCalls[3].args.autoplay, true);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    mockAgent.closeAllConnections?.();
    await new Promise<void>((resolve) => mockAgent.close(() => resolve()));
  }
});

test("Visual OS Agent: 0..1000 grounding, OverlayAnnotation hook, pacing, risk gating, kill switch, and cross-app context", async () => {
  const { server, base } = await createTestServer();
  const {
    mapNormalizedToPixels,
    groundingBoxToOverlayAnnotation,
    normalizePacingMode,
    isHighRiskActionPhrase,
  } = await import("./intentRouter.ts");
  const { validateToolArguments, classifyActionRiskTier } = await import("./safety.ts");

  try {
    // 1. Pure coordinate mapping & validation
    assert.deepEqual(mapNormalizedToPixels(0, 0, 1920, 1080), {
      x: 0,
      y: 0,
      screenWidth: 1920,
      screenHeight: 1080,
    });
    assert.deepEqual(mapNormalizedToPixels(1000, 1000, 1920, 1080), {
      x: 1919,
      y: 1079,
      screenWidth: 1920,
      screenHeight: 1080,
    });
    assert.deepEqual(mapNormalizedToPixels(500, 500, 2560, 1440), {
      x: 1280,
      y: 720,
      screenWidth: 2560,
      screenHeight: 1440,
    });
    assert.equal(mapNormalizedToPixels(-1, 500, 1920, 1080), null);
    assert.equal(mapNormalizedToPixels(1001, 500, 1920, 1080), null);
    assert.equal(mapNormalizedToPixels(Number.NaN, 500, 1920, 1080), null);

    // 2. Grounding box -> 0..1 OverlayAnnotation hook
    const ann = groundingBoxToOverlayAnnotation(
      { x: 250, y: 500, w: 120, h: 60, label: "Play button", kind: "circle" },
      { now: 123456 },
    );
    assert.ok(ann);
    assert.equal(ann.x, 0.25);
    assert.equal(ann.y, 0.5);
    assert.equal(ann.w, 0.12);
    assert.equal(ann.h, 0.06);
    assert.equal(ann.label, "Play button");
    assert.equal(ann.kind, "circle");
    assert.equal(groundingBoxToOverlayAnnotation({ x: 1200, y: 100, w: 50, h: 50 }), null);

    // 3. Pacing normalization & endpoint
    assert.equal(normalizePacingMode("deliberate"), "deliberate");
    assert.equal(normalizePacingMode("slow"), "deliberate");
    assert.equal(normalizePacingMode("balanced"), "balanced");
    assert.equal(normalizePacingMode("high_speed"), "high_speed");
    assert.equal(normalizePacingMode("fast"), "high_speed");

    const paceRes = await fetch(`${base}/api/skydive/pacing`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "deliberate" }),
    });
    assert.equal(paceRes.status, 200);
    const paceJson = (await paceRes.json()) as { ok: boolean; pacing_mode: string; pacing_config: { captureFps: number } };
    assert.equal(paceJson.ok, true);
    assert.equal(paceJson.pacing_mode, "deliberate");
    assert.equal(paceJson.pacing_config.captureFps, 0.5);

    const badPace = await fetch(`${base}/api/skydive/pacing`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "warp_speed" }),
    });
    assert.equal(badPace.status, 400);

    // 4. POST /api/skydive/ground stores overlay hook in task context
    const groundRes = await fetch(`${base}/api/skydive/ground`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        x: 500,
        y: 800,
        w: 150,
        h: 70,
        label: "Complete Purchase",
        kind: "box",
        screen_width: 1920,
        screen_height: 1080,
        conversation_id: "cross-app-1",
      }),
    });
    assert.equal(groundRes.status, 200);
    const groundJson = (await groundRes.json()) as {
      ok: boolean;
      grounding: { pixel: { x: number; y: number } };
      annotations: Array<{ x: number; y: number; label: string }>;
    };
    assert.equal(groundJson.ok, true);
    assert.equal(groundJson.grounding.pixel.x, 960);
    assert.equal(groundJson.grounding.pixel.y, 863);
    assert.equal(groundJson.annotations[0].label, "Complete Purchase");

    // 5. Risk-gating pauses on purchase/send/delete/sudo and returns highlighted annotation
    assert.equal(isHighRiskActionPhrase("complete the purchase now"), true);
    assert.equal(isHighRiskActionPhrase("run sudo apt remove firefox"), true);
    assert.equal(isHighRiskActionPhrase("open calculator"), false);

    const riskRes = await fetch(`${base}/api/skydive/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        transcript: "checkout and purchase the item in this cart",
        active_window: "Mozilla Firefox",
        extracted_text: "Invoice #4821 Total $49",
        conversation_id: "cross-app-1",
      }),
    });
    assert.equal(riskRes.status, 200);
    const riskJson = (await riskRes.json()) as {
      needs_confirmation: boolean;
      annotations: Array<{ label: string }>;
      task_context: { extracted_text: string; active_window: string; step_history: Array<{ window: string }> };
    };
    assert.equal(riskJson.needs_confirmation, true);
    assert.equal(riskJson.annotations[0]?.label, "Complete Purchase");
    assert.equal(riskJson.task_context.extracted_text, "Invoice #4821 Total $49");

    // 6. Cross-app shared task memory persists extracted_text and step_history across window switch
    const switchRes = await fetch(`${base}/api/skydive/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        transcript: "draft a note using the invoice details",
        active_window: "Visual Studio Code",
        conversation_id: "cross-app-1",
      }),
    });
    assert.equal(switchRes.status, 200);
    const switchJson = (await switchRes.json()) as {
      target_app: string;
      task_context: {
        active_window: string;
        extracted_text: string;
        step_history: Array<{ window: string }>;
      };
    };
    assert.equal(switchJson.target_app, "Visual Studio Code");
    assert.equal(switchJson.task_context.extracted_text, "Invoice #4821 Total $49");
    assert.ok(switchJson.task_context.step_history.length >= 2);
    assert.equal(switchJson.task_context.step_history[0].window, "Mozilla Firefox");
    assert.equal(switchJson.task_context.step_history[1].window, "Visual Studio Code");

    // 7. Safety validation for drag_and_drop & sensitive clicks
    assert.equal(
      validateToolArguments("drag_and_drop", { from_x: 100, from_y: 200, to_x: 800, to_y: 600, normalized: true }).ok,
      true,
    );
    assert.equal(
      validateToolArguments("drag_and_drop", { from_x: 1200, from_y: 200, to_x: 800, to_y: 600, normalized: true }).ok,
      false,
    );
    assert.equal(classifyActionRiskTier("click_element", { target: "Checkout Now" }).requiresApproval, true);

    // 8. Hardware kill switch stop endpoint
    const stopRes = await fetch(`${base}/api/skydive/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "double_esc", reason: "User double-tapped Escape" }),
    });
    assert.equal(stopRes.status, 200);
    const stopJson = (await stopRes.json()) as { ok: boolean; stopped: boolean; source: string };
    assert.equal(stopJson.ok, true);
    assert.equal(stopJson.stopped, true);
    assert.equal(stopJson.source, "double_esc");
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Security audit PoC: blocks chained bypasses, null/string grounding coercion, non-string pacing, sensitive drag/label, and cross-user context leaks", async () => {
  const { server, base } = await createTestServer();
  const { classifyActionRiskTier } = await import("./safety.ts");
  const { groundingBoxToOverlayAnnotation, isHighRiskActionPhrase } = await import("./intentRouter.ts");

  try {
    // 1. Chained high-risk commands must pause BEFORE executing the leading benign action
    for (const chained of [
      "open calculator and then delete the file notes.txt",
      "open github && rm -rf /tmp/test",
      "open terminal; sudo apt remove firefox",
    ]) {
      const r = await fetch(`${base}/api/skydive/command`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transcript: chained,
          active_window: "GNOME Shell",
          conversation_id: "poc-chain",
        }),
      });
      assert.equal(r.status, 200);
      const j = (await r.json()) as { needs_confirmation: boolean; actions_taken: Array<{ tool: string }> };
      assert.equal(j.needs_confirmation, true, `Expected confirmation gate for: ${chained}`);
      assert.equal(j.actions_taken[0]?.tool, "safety_gate");
    }

    // 2. Alternate/indirect high-risk phrasing
    for (const phrase of [
      "email bob the invoice right now",
      "remove all files in downloads",
      "hit send on this draft",
      "place order for the laptop",
      "run this script to clean cache",
      "git push --force origin main",
    ]) {
      assert.equal(isHighRiskActionPhrase(phrase), true, `Expected high-risk detection for: ${phrase}`);
    }

    // 3. Reject null/empty/bool coercion on /api/skydive/ground and non-string /api/skydive/pacing
    const badGround = await fetch(`${base}/api/skydive/ground`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x: null, y: "", conversation_id: "poc-g" }),
    });
    assert.equal(badGround.status, 400);

    const badPaceType = await fetch(`${base}/api/skydive/pacing`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: 123 }),
    });
    assert.equal(badPaceType.status, 400);

    // 4. Grounding edge clamping ensures x+w<=1.0 and y+h<=1.0 at (1000, 1000)
    const edgeAnn = groundingBoxToOverlayAnnotation({ x: 1000, y: 1000, w: 80, h: 80 });
    assert.ok(edgeAnn);
    assert.ok(edgeAnn.x + edgeAnn.w <= 1.0000001);
    assert.ok(edgeAnn.y + edgeAnn.h <= 1.0000001);

    // 5. Sensitive drag_and_drop label & mouse_click label require approval
    assert.equal(
      classifyActionRiskTier("drag_and_drop", { from_x: 100, from_y: 100, to_x: 800, to_y: 800, label: "Move to Trash" })
        .requiresApproval,
      true,
    );
    assert.equal(
      classifyActionRiskTier("mouse_click", { x: 400, y: 500, normalized: true, label: "Delete Account" })
        .requiresApproval,
      true,
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Security audit PoC: task context is strictly isolated per authenticated userId", async () => {
  const auditLogger = new AuditLogger();
  let generation = 1;
  const companion = createCompanionRuntime({
    getInterruptGeneration: () => generation,
    bumpInterruptGeneration: () => ++generation,
  });
  const skydive = createSkydiveRouter({
    companion,
    auditLogger,
    getUserId: (req) => String(req.headers["x-test-user"] || "anonymous"),
  });
  const app = express();
  app.use(express.json());
  app.use("/api/skydive", skydive.router);
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    await fetch(`${base}/api/skydive/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "alice" },
      body: JSON.stringify({
        transcript: "checkout and purchase item",
        extracted_text: "Alice private tax note",
        conversation_id: "shared-id",
      }),
    });
    const bobCtx = await fetch(`${base}/api/skydive/context?conversation_id=shared-id`, {
      headers: { "x-test-user": "bob" },
    });
    assert.equal(bobCtx.status, 200);
    const bobJson = (await bobCtx.json()) as { task_context: { extracted_text: string; step_history: unknown[] } };
    assert.equal(bobJson.task_context.extracted_text, "");
    assert.equal(bobJson.task_context.step_history.length, 0);

    // Stop clears extracted_text and last_grounding for Alice
    await fetch(`${base}/api/skydive/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-user": "alice" },
      body: JSON.stringify({ source: "manual" }),
    });
    const aliceAfter = await fetch(`${base}/api/skydive/context?conversation_id=shared-id`, {
      headers: { "x-test-user": "alice" },
    });
    const aliceJson = (await aliceAfter.json()) as { task_context: { extracted_text: string; last_grounding: unknown } };
    assert.equal(aliceJson.task_context.extracted_text, "");
    assert.equal(aliceJson.task_context.last_grounding, null);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});



