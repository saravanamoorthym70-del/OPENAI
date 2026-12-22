import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  DEFAULT_PROJECT_ID,
  PersistentMemoryStore,
  normalizeProjectId,
} from "./memoryStore.ts";
import {
  MultiAgentOrchestrator,
  planMultiAgentTask,
  type AgentDomain,
  type OrchestratorEvent,
} from "./orchestrator.ts";
import type { AuditEntry } from "./security.ts";

function makeTempStorePath(name: string): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ultron-p78-${name}-`));
  return { dir, file: path.join(dir, "memory-store.json") };
}

test("Phase 7: normalizeProjectId sanitizes workspace tags and defaults to global", () => {
  assert.equal(normalizeProjectId(undefined), DEFAULT_PROJECT_ID);
  assert.equal(normalizeProjectId("   "), DEFAULT_PROJECT_ID);
  assert.equal(normalizeProjectId("OpenUltron / Backend!"), "openultron-backend");
  assert.equal(normalizeProjectId("my_proj.v2"), "my_proj.v2");
});

test("Phase 7: project isolation prevents bleed across store, list, search, and conversations", () => {
  const store = new PersistentMemoryStore({ persistPath: null });
  const userId = "alice";

  const a = store.store({
    userId,
    projectId: "alpha-app",
    category: "projects",
    content: "Use FastAPI with strict pydantic validation for alpha deployment.",
  });
  const b = store.store({
    userId,
    projectId: "beta-site",
    category: "projects",
    content: "Use Tailwind v4 static build for beta landing page.",
  });
  const g = store.store({
    userId,
    category: "preferences",
    content: "Prefer concise British voice responses during casual chat.",
  });

  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(g.ok, true);
  assert.equal(g.item?.projectId, "global");

  // List isolation
  assert.equal(store.list(userId, { projectId: "alpha-app" }).length, 1);
  assert.equal(store.list(userId, { projectId: "beta-site" }).length, 1);
  assert.equal(store.list(userId, { projectId: "global" }).length, 1);
  assert.equal(store.list(userId).length, 3);

  // Search isolation — alpha query must not return beta or global items
  const alphaHits = store.search(userId, "deployment", 5, undefined, "alpha-app");
  assert.equal(alphaHits.length, 1);
  assert.equal(alphaHits[0].projectId, "alpha-app");
  assert.equal(store.search(userId, "Tailwind", 5, undefined, "alpha-app").length, 0);
  assert.equal(store.search(userId, "FastAPI", 5, undefined, "global").length, 0);

  // Conversation isolation
  store.recordConversationTurn({
    userId,
    projectId: "alpha-app",
    userText: "How should we deploy alpha?",
    assistantText: "Use FastAPI with systemd.",
    language: "en-IN",
  });
  store.recordConversationTurn({
    userId,
    projectId: "beta-site",
    userText: "Update hero spacing",
    assistantText: "Adjusted hero padding.",
    language: "en-IN",
  });
  assert.equal(store.listConversations(userId, "alpha-app").length, 1);
  assert.equal(store.listConversations(userId, "beta-site").length, 1);
  assert.equal(store.listConversations(userId, "global").length, 0);

  // listProjects counts
  const projects = store.listProjects(userId);
  assert.deepEqual(projects, [
    { projectId: "global", count: 1 },
    { projectId: "alpha-app", count: 1 },
    { projectId: "beta-site", count: 1 },
  ]);
});

test("Phase 7: privacy controls — secret rejection, scoped delete, export, and clearProject", () => {
  const store = new PersistentMemoryStore({ persistPath: null });
  const userId = "bob";

  const rejected = store.store({
    userId,
    projectId: "alpha",
    content: "OPENAI_API_KEY=sk-1234567890abcdefghijklmnop1234567890",
  });
  assert.equal(rejected.ok, false);

  const itemA = store.store({
    userId,
    projectId: "alpha",
    category: "projects",
    content: "Alpha note one",
  });
  const itemA2 = store.store({
    userId,
    projectId: "alpha",
    category: "projects",
    content: "Alpha note two",
  });
  const itemB = store.store({
    userId,
    projectId: "beta",
    category: "projects",
    content: "Beta note one",
  });
  assert.ok(itemA.item && itemA2.item && itemB.item);

  store.recordConversationTurn({
    userId,
    projectId: "alpha",
    userText: "alpha chat",
    assistantText: "alpha reply",
    language: "en-IN",
  });
  store.recordConversationTurn({
    userId,
    projectId: "beta",
    userText: "beta chat",
    assistantText: "beta reply",
    language: "en-IN",
  });

  // Wrong project scope must not delete an entry from another project
  assert.equal(store.deleteById(userId, itemA.item.id, "beta"), false);
  assert.equal(store.deleteById(userId, itemA.item.id, "alpha"), true);

  // Scoped export only contains requested project
  const alphaExport = store.exportAll(userId, "alpha");
  assert.equal(alphaExport.projectId, "alpha");
  assert.equal(alphaExport.memories.length, 1);
  assert.equal(alphaExport.memories[0].id, itemA2.item.id);
  assert.equal(alphaExport.conversations.length, 1);

  // clearProject leaves beta intact
  const cleared = store.clearProject(userId, "alpha");
  assert.deepEqual(cleared, {
    projectId: "alpha",
    deletedMemories: 1,
    deletedConversations: 1,
  });
  assert.equal(store.list(userId, { projectId: "alpha" }).length, 0);
  assert.equal(store.listConversations(userId, "alpha").length, 0);
  assert.equal(store.list(userId, { projectId: "beta" }).length, 1);
  assert.equal(store.listConversations(userId, "beta").length, 1);
});

test("Phase 7: legacy JSON file without projectId backfills to global on load", () => {
  const { dir, file } = makeTempStorePath("legacy");
  try {
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        users: {
          legacyUser: {
            memories: [
              {
                id: "mem_legacy1",
                userId: "legacyUser",
                category: "preferences",
                content: "Legacy entry before project isolation",
                metadata: {},
                created_at: 1700000000,
              },
            ],
            conversations: [
              {
                id: "conv_legacy1",
                userId: "legacyUser",
                title: "Legacy chat",
                language: "en-IN",
                turns: [],
                createdAt: 1700000000,
                updatedAt: 1700000000,
              },
            ],
            preferences: { language: "en-IN" },
            frequentApps: {},
          },
        },
      }),
      "utf8",
    );
    const loaded = new PersistentMemoryStore({ persistPath: file });
    const items = loaded.list("legacyUser", { projectId: "global" });
    assert.equal(items.length, 1);
    assert.equal(items[0].projectId, "global");
    assert.equal(loaded.listConversations("legacyUser", "global").length, 1);
    assert.equal(loaded.list("legacyUser", { projectId: "other-project" }).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 8: planMultiAgentTask routes all 6 domains deterministically", () => {
  assert.equal(planMultiAgentTask("Open Firefox").steps[0].agent, "desktop");
  assert.equal(planMultiAgentTask("What is on my screen right now?").steps[0].agent, "vision");
  assert.equal(planMultiAgentTask("Compare Vite vs Webpack for React").steps[0].agent, "research");
  assert.equal(planMultiAgentTask("Check git status in the repository").steps[0].agent, "engineering");
  assert.equal(planMultiAgentTask("Run a security audit on permissions").steps[0].agent, "security");
  assert.equal(planMultiAgentTask("Remember that my staging port is 8081").steps[0].agent, "memory");
});

test("Phase 8: Tier-1 risk gate blocks unapproved mutating steps and allows approved ones", async () => {
  const audited: Array<Omit<AuditEntry, "id" | "ts">> = [];
  const called: AgentDomain[] = [];

  const orchestrator = new MultiAgentOrchestrator({
    auditLogger: {
      record(entry) {
        audited.push(entry);
        return { id: "a1", ts: new Date().toISOString(), ...entry };
      },
    },
    handlers: {
      desktop: async (step) => {
        called.push("desktop");
        return { ok: true, status: "completed", summary: `Ran ${step.tool}` };
      },
      engineering: async (step) => {
        called.push("engineering");
        return { ok: true, status: "completed", summary: `Applied ${step.tool}` };
      },
      security: async () => {
        called.push("security");
        return { ok: true, status: "completed", summary: "Security audit clean." };
      },
    },
  });

  // 1. Read-only security audit runs automatically
  const secRes = await orchestrator.execute({
    plan: planMultiAgentTask("Run a security audit"),
    userId: "u1",
  });
  assert.equal(secRes.status, "completed");
  assert.deepEqual(called, ["security"]);

  // 2. Destructive desktop delete_file is blocked without approval
  const delPlan = {
    taskId: "t_del",
    goal: "Delete old backup",
    projectId: "global",
    intent: planMultiAgentTask("Open Firefox").intent,
    steps: [
      {
        id: "s1",
        agent: "desktop" as const,
        label: "Delete file",
        tool: "delete_file",
        args: { path: "/home/user/old.log" },
      },
    ],
  };
  const blockedRes = await orchestrator.execute({ plan: delPlan, userId: "u1" });
  assert.equal(blockedRes.status, "approval_required");
  assert.equal(blockedRes.activeAgent, "desktop");
  assert.equal(blockedRes.steps[0].step.riskTier, "approval");
  assert.deepEqual(called, ["security"]); // desktop handler was NOT invoked
  assert.ok(audited.some((a) => a.action === "orchestrator_step_blocked" && a.status === "pending"));

  // 3. Engineering code_edit is blocked until approveStep returns true
  const engPlan = {
    taskId: "t_eng",
    goal: "Refactor auth helper",
    projectId: "alpha",
    intent: planMultiAgentTask("Check git status").intent,
    steps: [
      {
        id: "s1",
        agent: "engineering" as const,
        label: "Apply code edit",
        tool: "code_edit",
      },
    ],
  };
  const engBlocked = await orchestrator.execute({
    plan: engPlan,
    userId: "u1",
    approveStep: async () => false,
  });
  assert.equal(engBlocked.status, "approval_required");
  assert.equal(called.includes("engineering"), false);

  const engAllowed = await orchestrator.execute({
    plan: engPlan,
    userId: "u1",
    approveStep: async () => true,
  });
  assert.equal(engAllowed.status, "completed");
  assert.equal(called.includes("engineering"), true);
});

test("Phase 8: shared AbortSignal propagates cancellation and stops downstream steps", async () => {
  const events: OrchestratorEvent[] = [];
  const executed: string[] = [];
  const ac = new AbortController();

  const orchestrator = new MultiAgentOrchestrator({
    handlers: {
      memory: async (_step, ctx) => {
        executed.push("memory");
        assert.equal(ctx.signal.aborted, false);
        ac.abort();
        assert.equal(ctx.signal.aborted, true);
        return { ok: true, status: "completed", summary: "Loaded memory" };
      },
      research: async () => {
        executed.push("research");
        return { ok: true, status: "completed", summary: "Should never run" };
      },
    },
  });

  const multiPlan = {
    taskId: "t_cancel",
    goal: "Load memory then research",
    projectId: "alpha",
    intent: planMultiAgentTask("recall my notes").intent,
    steps: [
      { id: "s1", agent: "memory" as const, label: "Search memory", tool: "memory_search", requiresApproval: false },
      { id: "s2", agent: "research" as const, label: "Search web", tool: "web_research", requiresApproval: false },
    ],
  };

  const res = await orchestrator.execute({
    plan: multiPlan,
    userId: "u1",
    signal: ac.signal,
    onEvent: (ev) => events.push(ev),
  });

  assert.equal(res.status, "cancelled");
  assert.deepEqual(executed, ["memory"]);
  assert.ok(events.some((e) => e.type === "agent" && e.agent === "memory"));
  assert.ok(events.some((e) => e.type === "step" && e.stage === "cancelled"));

  // Pre-aborted signal stops before step 1 even runs
  const preAborted = new AbortController();
  preAborted.abort();
  const preExecuted: string[] = [];
  const preRes = await orchestrator.execute({
    plan: multiPlan,
    userId: "u1",
    signal: preAborted.signal,
  });
  assert.equal(preRes.status, "cancelled");
  assert.equal(preExecuted.length, 0);
  assert.equal(preRes.steps[0].result.status, "cancelled");
});
