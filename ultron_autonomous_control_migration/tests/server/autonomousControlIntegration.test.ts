import assert from "node:assert/strict";
import test from "node:test";
import { parseDesktopVoiceCommand } from "./voiceCommandRouter.ts";
import { classifyIntent } from "./intentRouter.ts";
import { ALLOWLISTED_TOOLS } from "./safety.ts";
import { PermissionManager, TOOL_SCOPE_MAP } from "./permissionManager.ts";
import { MultiAgentOrchestrator, planMultiAgentTask } from "./orchestrator.ts";

test("Phase 6: EN, Tamil, and Tanglish autonomous system/file commands resolve to registered tools with safe approval flags", () => {
  const cases: Array<{ phrase: string; tool: string; requiresConfirmation: boolean; checkArgs?: Record<string, unknown> }> = [
    { phrase: "open my Documents folder", tool: "list_directory", requiresConfirmation: false, checkArgs: { path: "Documents" } },
    { phrase: "Documents folder open pannu", tool: "list_directory", requiresConfirmation: false, checkArgs: { path: "Documents" } },
    { phrase: "என் ஆவணங்கள் கோப்புறையை திற", tool: "list_directory", requiresConfirmation: false, checkArgs: { path: "Documents" } },
    { phrase: "find all Python files in src", tool: "search_files", requiresConfirmation: false, checkArgs: { extension: "py", path: "src" } },
    { phrase: "python files thedu", tool: "search_files", requiresConfirmation: false, checkArgs: { extension: "py" } },
    { phrase: "check which applications are installed", tool: "get_installed_apps", requiresConfirmation: false },
    { phrase: "installed apps kaatu", tool: "get_installed_apps", requiresConfirmation: false },
    { phrase: "நிறுவப்பட்ட செயலிகளை காட்டு", tool: "get_installed_apps", requiresConfirmation: false },
    { phrase: "show running processes", tool: "list_processes", requiresConfirmation: false },
    { phrase: "running processes kaatu", tool: "list_processes", requiresConfirmation: false },
    { phrase: "show services", tool: "list_services", requiresConfirmation: false, checkArgs: { scope: "system" } },
    { phrase: "services kaatu", tool: "list_services", requiresConfirmation: false, checkArgs: { scope: "system" } },
    { phrase: "create a folder named experiments", tool: "make_directory", requiresConfirmation: true, checkArgs: { path: "experiments", parents: true } },
    { phrase: "experiments folder create pannu", tool: "make_directory", requiresConfirmation: true, checkArgs: { path: "experiments", parents: true } },
    { phrase: "copy report.txt to backup.txt", tool: "copy_file", requiresConfirmation: true, checkArgs: { source: "report.txt", destination: "backup.txt", overwrite: false } },
    { phrase: "notes.txt ah backup.txt ku copy pannu", tool: "copy_file", requiresConfirmation: true, checkArgs: { source: "notes.txt", destination: "backup.txt", overwrite: false } },
    { phrase: "install dev dependency vitest", tool: "install_package", requiresConfirmation: true, checkArgs: { packageName: "vitest" } },
    { phrase: "run the ULTRON tests", tool: "run_terminal_command", requiresConfirmation: true, checkArgs: { command: "npm", args: ["test"] } },
  ];

  for (const tc of cases) {
    const parsed = parseDesktopVoiceCommand(tc.phrase);
    assert.ok(parsed, `Expected parsed command for "${tc.phrase}"`);
    assert.equal(parsed.tool, tc.tool, `Wrong tool for "${tc.phrase}"`);
    assert.equal(parsed.validationError, undefined, `Unexpected validation error for "${tc.phrase}": ${parsed.validationError}`);
    assert.equal(parsed.requiresConfirmation, tc.requiresConfirmation, `Wrong confirmation flag for "${tc.phrase}"`);
    assert.ok(ALLOWLISTED_TOOLS[parsed.tool], `Tool "${parsed.tool}" must be registered in ALLOWLISTED_TOOLS`);
    assert.ok(TOOL_SCOPE_MAP[parsed.tool], `Tool "${parsed.tool}" must be mapped in TOOL_SCOPE_MAP`);
    if (tc.checkArgs) {
      assert.deepEqual(parsed.args, tc.checkArgs, `Arg mismatch for "${tc.phrase}"`);
    }
  }

  // Ensure classifyIntent routes natural language directly to desktop_action (not conversation)
  for (const phrase of [
    "open my Documents folder",
    "find all Python files in src",
    "check which applications are installed",
    "show running processes",
    "create a folder named experiments",
  ]) {
    const intent = classifyIntent(phrase);
    assert.equal(intent.intent, "desktop_action", `Expected desktop_action for "${phrase}", got ${intent.intent}`);
  }
});

test("Phase 7: Orchestrator enforces PermissionManager gates, zero mutating retries, read-only retries, timeouts, and emergency stop", async () => {
  const pm = new PermissionManager({ persistPath: null });

  // 1. Planner routes system and terminal commands to dedicated domains
  const sysPlan = planMultiAgentTask("show running processes");
  assert.equal(sysPlan.steps[0]?.agent, "system");
  assert.equal(sysPlan.steps[0]?.tool, "list_processes");

  const termPlan = planMultiAgentTask("run the ULTRON tests");
  assert.equal(termPlan.steps[0]?.agent, "terminal");
  assert.equal(termPlan.steps[0]?.tool, "run_terminal_command");

  // 2. Level 3 hard-block inside orchestrator even if approveStep returns true
  let l3Calls = 0;
  const orch = new MultiAgentOrchestrator({
    permissionManager: pm,
    maxReadOnlyRetries: 1,
    handlers: {
      system: async () => {
        l3Calls += 1;
        return { ok: true, status: "completed", summary: "should never run" };
      },
      terminal: async () => {
        l3Calls += 1;
        return { ok: false, status: "failed", summary: "mutating failure" };
      },
    },
  });

  const l3Result = await orch.execute({
    userId: "alice",
    approveStep: async () => true,
    plan: {
      taskId: "t_l3",
      goal: "blocked root shell op",
      projectId: "global",
      intent: classifyIntent("hi"),
      steps: [
        {
          id: "s1",
          agent: "system",
          label: "Root shell attempt",
          tool: "run_terminal_command",
          permissionScope: "system.root_shell",
          args: { command: "bash", args: ["-c", "id"] },
        },
      ],
    },
  });
  assert.equal(l3Result.status, "approval_required");
  assert.equal(l3Calls, 0);
  assert.match(l3Result.summary, /Blocked by Permission Manager/i);

  const l2Denied = await orch.execute({
    userId: "alice",
    approveStep: async () => false,
    plan: {
      taskId: "t_l2_deny",
      goal: "privileged action without approval",
      projectId: "global",
      intent: classifyIntent("hi"),
      steps: [
        {
          id: "s1",
          agent: "system",
          label: "Privileged action",
          tool: "privileged_action",
          args: { summary: "admin test" },
        },
      ],
    },
  });
  assert.equal(l2Denied.status, "approval_required");
  assert.equal(l3Calls, 0);

  // 3. Zero auto-retry on mutating/terminal steps
  let mutatingAttempts = 0;
  const orchRetry = new MultiAgentOrchestrator({
    permissionManager: pm,
    maxReadOnlyRetries: 2,
    handlers: {
      terminal: async () => {
        mutatingAttempts += 1;
        return { ok: false, status: "failed", summary: "boom" };
      },
      system: async () => {
        mutatingAttempts += 1;
        if (mutatingAttempts === 2) {
          return { ok: false, status: "failed", summary: "transient read glitch" };
        }
        return { ok: true, status: "completed", summary: "ok on retry" };
      },
    },
  });

  const mutRes = await orchRetry.execute({
    userId: "alice",
    approveStep: async () => true,
    plan: {
      taskId: "t_mut",
      goal: "run mutating cmd",
      projectId: "global",
      intent: classifyIntent("hi"),
      steps: [
        {
          id: "s1",
          agent: "terminal",
          label: "Run npm test",
          tool: "run_terminal_command",
          args: { command: "npm", args: ["test"] },
        },
      ],
    },
  });
  assert.equal(mutRes.status, "failed");
  assert.equal(mutatingAttempts, 1, "Mutating/terminal steps must NEVER auto-retry");

  // Read-only step retries once and succeeds
  const readRes = await orchRetry.execute({
    userId: "alice",
    plan: {
      taskId: "t_read",
      goal: "list processes",
      projectId: "global",
      intent: classifyIntent("hi"),
      steps: [
        {
          id: "s1",
          agent: "system",
          label: "List processes",
          tool: "list_processes",
        },
      ],
    },
  });
  assert.equal(readRes.status, "completed");
  assert.equal(mutatingAttempts, 3);

  // 4. Task history is user-isolated
  assert.equal(orchRetry.listTasks("alice").length, 2);
  assert.equal(orchRetry.listTasks("bob").length, 0);

  // 5. Step timeout enforcement + emergency stop
  const orchSlow = new MultiAgentOrchestrator({
    permissionManager: pm,
    defaultStepTimeoutMs: 1000,
    maxReadOnlyRetries: 0,
    handlers: {
      system: async (_step, ctx) => {
        await new Promise((resolve, reject) => {
          const id = setTimeout(resolve, 2000);
          ctx.signal.addEventListener("abort", () => {
            clearTimeout(id);
            reject(new Error("aborted"));
          });
        });
        return { ok: true, status: "completed", summary: "done" };
      },
    },
  });

  const timeoutRes = await orchSlow.execute({
    userId: "alice",
    stepTimeoutMs: 60,
    plan: {
      taskId: "t_timeout",
      goal: "slow read",
      projectId: "global",
      intent: classifyIntent("hi"),
      steps: [{ id: "s1", agent: "system", label: "Slow op", tool: "list_processes" }],
    },
  });
  assert.equal(timeoutRes.status, "failed");
  assert.match(timeoutRes.summary, /timed out/i);

  const runningPromise = orchSlow.execute({
    userId: "alice",
    stepTimeoutMs: 5000,
    plan: {
      taskId: "t_stop",
      goal: "emergency stop test",
      projectId: "global",
      intent: classifyIntent("hi"),
      steps: [{ id: "s1", agent: "system", label: "Slow op", tool: "list_processes" }],
    },
  });
  // Bob cannot cancel Alice's task
  assert.equal(orchSlow.cancelAllForUser("bob"), 0);
  // Alice's emergency stop cancels Alice's task
  assert.equal(orchSlow.cancelAllForUser("alice"), 1);
  const stoppedRes = await runningPromise;
  assert.equal(stoppedRes.status, "cancelled");
});
