import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { UniversalToolRegistry } from "./universalToolRegistry.ts";
import { UniversalActionEngine, detectVoiceFollowUp } from "./universalActionEngine.ts";
import { createUaeRouter } from "./uaeRouter.ts";
import { PermissionManager } from "./permissionManager.ts";
import { TerminalExecutor } from "./terminalExecutor.ts";
import { PersistentMemoryStore } from "./memoryStore.ts";
import { AuditLogger, SessionAuthManager } from "./security.ts";

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-uae-"));
  const auditLogger = new AuditLogger({ persistPath: null });
  const permissionManager = new PermissionManager({ persistPath: null, auditLogger });
  const terminalExecutor = new TerminalExecutor({ allowedRoots: [root], permissionManager, auditLogger });
  const memoryStore = new PersistentMemoryStore({ persistPath: null });
  const registry = new UniversalToolRegistry();

  const engine = new UniversalActionEngine({
    workspaceRoot: root,
    allowedRoots: [root],
    registry,
    permissionManager,
    terminalExecutor,
    memoryStore,
    auditLogger,
    maxReadOnlyRetries: 1,
    transcriptDedupWindowMs: 5000,
    executeDesktopTool: async (tool, args) => {
      if (tool === "create_file" && typeof args.path === "string") {
        const dest = path.join(root, path.basename(args.path));
        fs.writeFileSync(dest, String(args.content || ""), "utf8");
        return { ok: true, executed: true, verified: true, detail: `Created ${dest}`, data: { path: dest } };
      }
      return { ok: true, executed: true, verified: true, detail: `Executed ${tool}`, data: { tool, args } };
    },
    getVisualObservation: () => ({ summary: "Desktop ready.", hasFreshFrame: true, hasOcr: true, activeWindow: "VS Code" }),
  });

  return {
    root,
    registry,
    permissionManager,
    terminalExecutor,
    memoryStore,
    auditLogger,
    engine,
    cleanup: () => {
      terminalExecutor.cancelAllForUser();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test("UAE Registry discovers all 10 domains and blocks unregistered capabilities", () => {
  const fx = makeFixture();
  try {
    const summary = fx.registry.getSummary();
    assert.ok(summary.total >= 50);
    for (const domain of ["browser", "desktop", "filesystem", "terminal", "apps", "system", "vision", "engineering", "memory", "research"]) {
      assert.ok((summary.byDomain[domain] ?? 0) >= 1, `Missing domain: ${domain}`);
    }
    assert.equal(fx.registry.resolve("fake_unregistered_tool"), null);
    const bad = fx.registry.validateInvocation("invented_shell_bypass", { cmd: "id" });
    assert.equal(bad.ok, false);

    // Rejects cyclic DAG
    const cyclePlan = fx.engine.planTask("cycle", {
      explicitSteps: [
        { id: "a", toolId: "list_processes", label: "A", args: {}, dependsOn: ["b"] },
        { id: "b", toolId: "list_processes", label: "B", args: {}, dependsOn: ["a"] },
      ],
    });
    assert.equal(cyclePlan.ok, false);
  } finally {
    fx.cleanup();
  }
});

test("UAE decomposes cross-app workflows (YouTube->VS Code->notes, Python imports, Tanglish) with dependencies", () => {
  const fx = makeFixture();
  try {
    const ytPlan = fx.engine.planTask("Find a Python tutorial on YouTube, open VS Code and create a learning notes file about it");
    assert.equal(ytPlan.ok, true);
    if (ytPlan.ok) {
      assert.equal(ytPlan.steps.length, 4);
      assert.equal(ytPlan.steps[0].toolId, "open_url");
      assert.equal(ytPlan.steps[2].toolId, "open_application");
      assert.equal(ytPlan.steps[3].toolId, "create_file");
      assert.equal(ytPlan.steps[3].requiresApproval, true);
      assert.deepEqual(ytPlan.steps[3].dependsOn, ["step_3"]);
    }

    const pyPlan = fx.engine.planTask("Find all Python files in my project, inspect their imports, identify missing dependencies and prepare a report");
    assert.equal(pyPlan.ok, true);
    if (pyPlan.ok) {
      assert.ok(pyPlan.steps.some((s) => s.toolId === "search_files"));
      assert.ok(pyPlan.steps.some((s) => s.toolId === "eng_repo_status"));
    }

    const tanglishPlan = fx.engine.planTask("En project open panni tests run pannu");
    assert.equal(tanglishPlan.ok, true);
    if (tanglishPlan.ok) {
      assert.ok(tanglishPlan.steps.some((s) => s.toolId === "eng_run_check"));
    }

    assert.equal(detectVoiceFollowUp("Do the next step."), "continue");
    assert.equal(detectVoiceFollowUp("Stop everything"), "stop_all");
    assert.equal(detectVoiceFollowUp("Undo the last change"), "undo");
    assert.equal(detectVoiceFollowUp("That's not what I meant"), "clarify_reject");
  } finally {
    fx.cleanup();
  }
});

test("UAE executes cross-app workflow, enforces L2 approval, L3 hard-block, verification, rollback, and duplicate guard", async () => {
  const fx = makeFixture();
  try {
    // 1. Seed a real file inside workspace root for patch + rollback
    const targetFile = path.join(fx.root, "sample.txt");
    fs.writeFileSync(targetFile, "hello v1\n", "utf8");

    // 2. Duplicate voice transcript guard
    const v1 = fx.engine.createTask({ userId: "alice", goal: "show running processes", source: "voice", autoStart: false });
    const v2 = fx.engine.createTask({ userId: "alice", goal: "Show   running processes", source: "voice", autoStart: false });
    assert.equal(v1.ok, true);
    assert.equal(v2.ok, true);
    if (v1.ok && v2.ok) {
      assert.equal(v2.duplicate, true);
      assert.equal(v1.task.taskId, v2.task.taskId);
    }

    // 3. Level 3 hard-block cannot be approved or executed
    const l3Created = fx.engine.createTask({
      userId: "alice",
      goal: "blocked root shell",
      autoStart: false,
      explicitSteps: [
        {
          id: "s1",
          toolId: "run_terminal_command",
          label: "Blocked root shell",
          args: { command: "bash", args: ["-c", "id"] },
          permissionScopeOverride: "system.root_shell",
        },
        {
          id: "s2",
          toolId: "list_processes",
          label: "Dependent step must be skipped",
          args: {},
          dependsOn: ["s1"],
        },
      ],
    });
    assert.equal(l3Created.ok, true);
    if (l3Created.ok) {
      const ran = await fx.engine.runTask(l3Created.task.taskId, "alice");
      assert.equal(ran?.status, "failed");
      assert.equal(ran?.steps[0].status, "blocked");
      assert.equal(ran?.steps[1].status, "skipped");
      assert.equal(ran?.steps[1].failureClass, "dependency_failed");
    }

    // 4. Patch with L2 approval -> verify backup -> rollback restores original content
    const patchTask = fx.engine.createTask({
      userId: "alice",
      goal: "update sample.txt",
      autoStart: false,
      explicitSteps: [
        {
          id: "p1",
          toolId: "eng_apply_patch",
          label: "Patch sample.txt",
          args: { path: "sample.txt", content: "hello v2\n" },
        },
      ],
    });
    assert.equal(patchTask.ok, true);
    if (patchTask.ok) {
      const awaiting = await fx.engine.runTask(patchTask.task.taskId, "alice");
      assert.equal(awaiting?.status, "awaiting_approval");
      const approval = awaiting?.pendingApprovals[0];
      assert.ok(approval);

      // Cross-user decision blocked
      const bobTry = fx.engine.decideApproval({
        taskId: patchTask.task.taskId,
        approvalId: approval.id,
        userId: "bob",
        decision: "approve",
      });
      assert.equal(bobTry.ok, false);
      assert.equal(bobTry.status, 404);

      // Alice approves -> executes & creates backup checkpoint
      const approved = fx.engine.decideApproval({
        taskId: patchTask.task.taskId,
        approvalId: approval.id,
        userId: "alice",
        decision: "approve",
        runAfterApprove: false,
      });
      assert.equal(approved.ok, true);
      const completed = await fx.engine.runTask(patchTask.task.taskId, "alice");
      assert.equal(completed?.status, "completed");
      assert.equal(completed?.steps[0].verification?.verified, true);
      assert.equal(fs.readFileSync(targetFile, "utf8"), "hello v2\n");

      // Rollback restores original file content
      const rolled = await fx.engine.rollbackTask(patchTask.task.taskId, "alice");
      assert.equal(rolled.ok, true);
      assert.equal(fs.readFileSync(targetFile, "utf8"), "hello v1\n");
    }

    // 5. Real memory persistence (user-isolated)
    const aliceMemories = fx.memoryStore.search("alice", "UAE Task", 10);
    assert.ok(aliceMemories.length >= 1);
    const bobMemories = fx.memoryStore.search("bob", "UAE Task", 10);
    assert.equal(bobMemories.length, 0);
  } finally {
    fx.cleanup();
  }
});

test("UAE HTTP router enforces authentication, cross-user isolation, voice follow-ups, and emergency stop", async () => {
  const fx = makeFixture();
  const auth = new SessionAuthManager({ persistPath: null, requireAuth: true });
  const admin = await auth.setupFirstAdmin({ username: "admin", password: "StrongAdminPassword!1", displayName: "Admin" });
  await auth.createUser({ username: "bob", password: "StrongBobPassword!1", role: "user" });
  const bob = await auth.login("bob", "StrongBobPassword!1");

  const app = express();
  app.use(express.json());
  app.use("/v1", auth.middleware);
  app.use("/v1/uae", createUaeRouter({ engine: fx.engine, registry: fx.registry }));
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    const unauth = await fetch(`${baseUrl}/v1/uae/registry`);
    assert.equal(unauth.status, 401);

    const reg = await fetch(`${baseUrl}/v1/uae/registry`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    assert.equal(reg.status, 200);

    const started = await fetch(`${baseUrl}/v1/uae/voice`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ transcript: "show running processes" }),
    });
    assert.equal(started.status, 201);
    const startedJson = (await started.json()) as { task: { taskId: string } };

    // Bob cannot view admin's task
    const bobView = await fetch(`${baseUrl}/v1/uae/tasks/${startedJson.task.taskId}`, {
      headers: { Authorization: `Bearer ${bob.token}` },
    });
    assert.equal(bobView.status, 404);

    // Duplicate transcript ignored
    const dup = await fetch(`${baseUrl}/v1/uae/voice`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ transcript: "show running processes" }),
    });
    assert.equal(dup.status, 200);
    const dupJson = (await dup.json()) as { duplicate: boolean };
    assert.equal(dupJson.duplicate, true);

    // Emergency stop
    const stopAll = await fetch(`${baseUrl}/v1/uae/voice`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ transcript: "stop everything" }),
    });
    assert.equal(stopAll.status, 200);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    fx.cleanup();
  }
});
