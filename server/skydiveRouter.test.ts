import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createCompanionRuntime } from "./companionRouter.ts";
import { createSkydiveRouter } from "./skydiveRouter.ts";
import { AuditLogger } from "./security.ts";

async function createTestServer(): Promise<{ server: Server; base: string }> {
  const auditLogger = new AuditLogger();
  let generation = 1;
  const companion = createCompanionRuntime({
    getInterruptGeneration: () => generation,
    bumpInterruptGeneration: () => {
      generation += 1;
      return generation;
    },
  });
  const skydive = createSkydiveRouter({
    companion,
    auditLogger,
    getUserId: () => "test-user",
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
