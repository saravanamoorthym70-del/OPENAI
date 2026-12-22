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

