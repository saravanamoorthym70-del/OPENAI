import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Request, Response } from "express";
import {
  SessionAuthManager,
  isLoopbackHost,
  resolveRequireAuth,
} from "./security.ts";
import {
  SystemMonitor,
  TaskScheduler,
  type ServiceProbeResult,
} from "./systemMonitor.ts";

function okProbe(detail = "ok"): ServiceProbeResult {
  return { configured: true, healthy: true, detail, latencyMs: 5 };
}

function failProbe(error = "unreachable"): ServiceProbeResult {
  return { configured: true, healthy: false, detail: error, error, latencyMs: 5 };
}

function unconfiguredProbe(detail = "not configured"): ServiceProbeResult {
  return { configured: false, healthy: false, detail, latencyMs: 0 };
}

test("Phase 9: SystemMonitor tracks all 5 services, trips circuit breaker, and auto-recovers via half_open", async () => {
  let clock = 1_000_000;
  let geminiUp = true;

  const monitor = new SystemMonitor({
    failureThreshold: 2,
    cooldownMs: 10_000,
    probeTimeoutMs: 500,
    now: () => clock,
    probes: {
      omniroute: async () => unconfiguredProbe(),
      gemini: async () => (geminiUp ? okProbe("gemini ready") : failProbe("503 unavailable")),
      nvidia: async () => okProbe("nvidia ready"),
      ollama: async () => okProbe("ollama ready"),
      local_agent: async () => okProbe("agent paired"),
    },
  });

  const healthy = await monitor.checkAll();
  assert.equal(healthy.status, "healthy");
  assert.equal(healthy.mode, "cloud");
  assert.equal(healthy.offlineFallback, false);
  assert.equal(healthy.recommendedProvider, "gemini");
  assert.equal(healthy.ollamaKeepAlive, "30m");
  assert.equal(healthy.services.omniroute.circuit, "closed"); // unconfigured stays closed

  // Two failures trip Gemini circuit open
  geminiUp = false;
  await monitor.checkAll({ force: true });
  assert.equal(monitor.isOpen("gemini"), false);
  await monitor.checkAll({ force: true });
  assert.equal(monitor.isOpen("gemini"), true);
  assert.equal(monitor.getSnapshot().services.gemini.circuit, "open");
  // Recommended provider automatically fails over to NVIDIA
  assert.equal(monitor.getSnapshot().recommendedProvider, "nvidia");

  // After cooldown, circuit transitions to half_open and auto-recovers on success
  clock += 10_500;
  assert.equal(monitor.isOpen("gemini"), false);
  assert.equal(monitor.getSnapshot().services.gemini.circuit, "half_open");

  geminiUp = true;
  await monitor.checkAll({ force: true });
  assert.equal(monitor.getSnapshot().services.gemini.circuit, "closed");
  assert.equal(monitor.getSnapshot().services.gemini.consecutiveFailures, 0);
  assert.equal(monitor.getSnapshot().recommendedProvider, "gemini");
});

test("Phase 9: SystemMonitor enables offline Ollama fallback and bounds hanging probes", async () => {
  const monitor = new SystemMonitor({
    failureThreshold: 1,
    cooldownMs: 10_000,
    probeTimeoutMs: 100,
    probes: {
      omniroute: async () => failProbe("omni offline"),
      // Simulate hanging cloud probe — must time out promptly without blocking
      gemini: async () =>
        new Promise<ServiceProbeResult>(() => {
          // intentionally never resolves
        }),
      nvidia: async () => failProbe("nvidia 429"),
      ollama: async () => okProbe("qwen3.5:2b ready"),
      local_agent: async () => failProbe("not paired"),
    },
  });

  const started = Date.now();
  const snap = await monitor.checkAll();
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 1000, `Expected bounded timeout, got ${elapsed}ms`);
  assert.equal(snap.offlineFallback, true);
  assert.equal(snap.mode, "offline_ollama");
  assert.equal(snap.status, "degraded");
  assert.equal(snap.recommendedProvider, "ollama");
  assert.equal(snap.ollamaKeepAlive, "30m");
  assert.match(snap.services.gemini.lastError || "", /timed out/i);

  // If Ollama also fails, status becomes offline / unavailable
  const fullyOffline = new SystemMonitor({
    failureThreshold: 1,
    probes: {
      omniroute: async () => failProbe(),
      gemini: async () => unconfiguredProbe(),
      nvidia: async () => unconfiguredProbe(),
      ollama: async () => failProbe("ollama stopped"),
      local_agent: async () => failProbe(),
    },
  });
  const offSnap = await fullyOffline.checkAll();
  assert.equal(offSnap.status, "offline");
  assert.equal(offSnap.mode, "unavailable");
  assert.equal(offSnap.recommendedProvider, "none");
});

test("Phase 9: TaskScheduler CRUD, cancel, repeating tick, and owner-only persistence", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-sched-"));
  const persistPath = path.join(dir, "tasks.json");
  let clock = 5_000_000;
  const ran: string[] = [];

  try {
    const scheduler = new TaskScheduler({
      persistPath,
      now: () => clock,
      onExecute: async (task) => {
        ran.push(task.title);
        return `done:${task.kind}`;
      },
    });

    // Validation
    assert.equal(scheduler.create({ userId: "u1", title: "   " }).ok, false);

    // One-shot reminder
    const r1 = scheduler.create({
      userId: "u1",
      projectId: "alpha",
      kind: "reminder",
      title: "Deploy check",
      message: "Verify logs",
      delayMs: 5_000,
    });
    assert.equal(r1.ok, true);
    assert.ok(r1.task);

    // Repeating health_check
    const r2 = scheduler.create({
      userId: "u1",
      projectId: "global",
      kind: "health_check",
      title: "Periodic health",
      intervalMs: 60_000,
      delayMs: 0,
    });
    assert.equal(r2.ok, true);
    assert.ok(r2.task);

    // User isolation
    assert.equal(scheduler.list("u2").length, 0);
    assert.equal(scheduler.cancel("u2", r1.task.id), false);

    // Cancel one-shot before execution
    assert.equal(scheduler.cancel("u1", r1.task.id), true);
    assert.equal(scheduler.get("u1", r1.task.id)?.status, "cancelled");

    // Tick executes only due repeating task and reschedules it
    const executed = await scheduler.tick();
    assert.equal(executed, 1);
    assert.deepEqual(ran, ["Periodic health"]);
    const afterTick = scheduler.get("u1", r2.task.id);
    assert.equal(afterTick?.status, "pending");
    assert.equal(afterTick?.runs, 1);
    assert.equal(afterTick?.runAt, clock + 60_000);

    // Reload from persisted 0600 file
    const mode = fs.statSync(persistPath).mode & 0o777;
    assert.equal(mode, 0o600);
    const reloaded = new TaskScheduler({ persistPath, now: () => clock });
    assert.equal(reloaded.list("u1").length, 2);
    assert.equal(reloaded.stats().cancelled, 1);
    assert.equal(reloaded.stats().pending, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 10: isLoopbackHost and resolveRequireAuth enforce auth on non-loopback binds", () => {
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("127.0.1.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("[::1]"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);
  assert.equal(isLoopbackHost("::"), false);
  assert.equal(isLoopbackHost("192.168.1.42"), false);
  assert.equal(isLoopbackHost("ultron.internal"), false);

  // Loopback default is frictionless
  assert.equal(resolveRequireAuth({ host: "127.0.0.1", requireAuthEnv: "" }).required, false);
  assert.equal(resolveRequireAuth({ host: "localhost", requireAuthEnv: "" }).required, false);
  assert.equal(resolveRequireAuth({ host: "::1", requireAuthEnv: "" }).required, false);

  // Non-loopback auto-enforces auth
  assert.equal(resolveRequireAuth({ host: "0.0.0.0", requireAuthEnv: "" }).required, true);
  assert.equal(resolveRequireAuth({ host: "192.168.1.42", requireAuthEnv: "" }).required, true);

  // Explicit env overrides win
  assert.equal(resolveRequireAuth({ host: "127.0.0.1", requireAuthEnv: "1" }).required, true);
  assert.equal(resolveRequireAuth({ host: "0.0.0.0", requireAuthEnv: "0" }).required, false);
});

test("Phase 10: SessionAuthManager blocks unauthenticated non-loopback requests and allows loopback", () => {
  const prevEnv = process.env.ULTRON_REQUIRE_AUTH;
  delete process.env.ULTRON_REQUIRE_AUTH;
  try {
    const remoteAuth = new SessionAuthManager({ persistPath: null, host: "0.0.0.0" });
    assert.equal(remoteAuth.isAuthRequired, true);

    let statusCode = 0;
    let body: unknown = null;
    let nextCalled = false;
    const mockRes = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(payload: unknown) {
        body = payload;
        return this;
      },
    } as unknown as Response;

    remoteAuth.middleware({ headers: {} } as Request, mockRes, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, false);
    assert.equal(statusCode, 401);
    assert.deepEqual(body, { detail: "Authentication required." });

    const localAuth = new SessionAuthManager({ persistPath: null, host: "127.0.0.1" });
    assert.equal(localAuth.isAuthRequired, false);
    let localNext = false;
    localAuth.middleware({ headers: {} } as Request, mockRes, () => {
      localNext = true;
    });
    assert.equal(localNext, true);
  } finally {
    if (prevEnv !== undefined) process.env.ULTRON_REQUIRE_AUTH = prevEnv;
  }
});
