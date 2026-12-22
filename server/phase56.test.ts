import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import express from "express";
import {
  buildDiffPreview,
  buildRollbackSummary,
  createEngineeringRuntime,
  validatePlannedEdits,
  type EngineeringRpcClient,
} from "./engineeringRouter.ts";
import { runGroundedWebResearch } from "./gemini.ts";
import { classifyIntent } from "./intentRouter.ts";
import { AuditLogger } from "./security.ts";

describe("Phase 5 — Autonomous engineering router hardening", () => {
  it("validates planned edit paths and blocks traversal/absolute/invalid edits", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-eng-val-"));
    try {
      const ok = validatePlannedEdits(tmp, [
        { path: "src/app.ts", content: "export const x = 1;\n", reason: "add x" },
      ]);
      assert.equal(ok.ok, true);
      if (ok.ok) {
        assert.equal(ok.edits.length, 1);
        assert.equal(ok.edits[0].path, "src/app.ts");
      }

      for (const bad of [
        [{ path: "/etc/passwd", content: "x" }],
        [{ path: "../outside.ts", content: "x" }],
        [{ path: "src/../../outside.ts", content: "x" }],
        [{ path: "src/bad\0.ts", content: "x" }],
        [{ path: "src/a.ts", content: 123 }],
        "not-an-array",
      ]) {
        const res = validatePlannedEdits(tmp, bad);
        assert.equal(res.ok, false, `Expected invalid for ${JSON.stringify(bad)}`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("generates read-only unified diff preview with deterministic SHA-256 hash", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-eng-diff-"));
    try {
      fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "src/demo.ts"), "export const a = 1;\n", "utf8");

      const preview = buildDiffPreview(tmp, [
        { path: "src/demo.ts", content: "export const a = 2;\n", reason: "bump a" },
        { path: "src/new.ts", content: "export const b = 3;\n", reason: "add b" },
      ]);

      assert.equal(preview.files.length, 2);
      assert.equal(preview.files[0].action, "modify");
      assert.equal(preview.files[1].action, "create");
      assert.equal(preview.totalAdded, 2);
      assert.equal(preview.totalRemoved, 1);
      assert.match(preview.combinedDiff, /-export const a = 1;/);
      assert.match(preview.combinedDiff, /\+export const a = 2;/);
      assert.match(preview.diffHash, /^[a-f0-9]{64}$/);
      // Original file on disk must remain untouched
      assert.equal(fs.readFileSync(path.join(tmp, "src/demo.ts"), "utf8"), "export const a = 1;\n");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces diff preview + approval gate, hash match, verification rollback summary, and audit logs", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-eng-http-"));
    fs.writeFileSync(path.join(tmp, "index.ts"), "export const v = 1;\n", "utf8");

    const audit = new AuditLogger({ persistPath: null });
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const mockBridge: EngineeringRpcClient = {
      async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
        calls.push({ method, params });
        if (method === "start_task") {
          return {
            task_id: "eng-test1",
            status: "awaiting_approval",
            modified_files: [],
            pending_approvals: [{ id: "apr-1", status: "pending" }],
            git_checkpoint: { available: true, commit: "abc1234", backup_dir: "/tmp/bak-1" },
          } as T;
        }
        if (method === "decide_approval") {
          return {
            task_id: "eng-test1",
            status: "failed",
            rollback_available: true,
            modified_files: [{ path: "index.ts", action: "modify", applied: true }],
            test_results: [{ name: "unit-tests", status: "failed" }],
            git_checkpoint: { available: true, commit: "abc1234", backup_dir: "/tmp/bak-1" },
          } as T;
        }
        if (method === "rollback") {
          return {
            restored_files: ["index.ts"],
            state: { task_id: "eng-test1", rollback_available: false, status: "cancelled" },
          } as T;
        }
        return { ok: true } as T;
      },
      close() {},
    };

    const runtime = createEngineeringRuntime({
      workspaceRoot: tmp,
      auditLogger: audit,
      bridge: mockBridge,
      runVerification: async () => ({
        ok: false,
        command: "npm test",
        summary: "1 test failed",
        failingSuites: ["phase5-check"],
      }),
    });

    const app = express();
    app.use(express.json());
    app.use("/v1/engineering", runtime.router);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}/v1/engineering`;

    try {
      // 1. preview_only returns diff without calling bridge.start_task
      const previewRes = await fetch(`${base}/tasks/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          request: "Bump version constant",
          preview_only: true,
          auto_approve: true,
          planned_edits: [{ path: "index.ts", content: "export const v = 2;\n" }],
        }),
      });
      assert.equal(previewRes.status, 200);
      const previewBody = (await previewRes.json()) as Record<string, unknown>;
      assert.equal(calls.length, 0);
      const gatePreview = previewBody.approval_gate as Record<string, unknown>;
      assert.equal(gatePreview.required, true);
      assert.equal(gatePreview.autoApproveOverridden, true);

      // 2. start_task forces auto_approve=false even if client requested auto_approve=true
      const startRes = await fetch(`${base}/tasks/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          request: "Bump version constant",
          auto_approve: true,
          planned_edits: [{ path: "index.ts", content: "export const v = 2;\n" }],
        }),
      });
      assert.equal(startRes.status, 200);
      const startBody = (await startRes.json()) as Record<string, unknown>;
      const startCall = calls.find((c) => c.method === "start_task");
      assert.ok(startCall);
      assert.equal(startCall.params.auto_approve, false);
      const diffHash = (startBody.diff_preview as { diffHash: string }).diffHash;
      assert.match(diffHash, /^[a-f0-9]{64}$/);

      // 3. Mismatched diffHash is rejected with 409
      const badDecide = await fetch(`${base}/approvals/apr-1/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approve: true, diffHash: "deadbeef" }),
      });
      assert.equal(badDecide.status, 409);

      // 4. Matching diffHash executes approval, runs verification, and returns concrete rollback summary
      const decideRes = await fetch(`${base}/approvals/apr-1/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approve: true, diffHash }),
      });
      assert.equal(decideRes.status, 200);
      const decideBody = (await decideRes.json()) as Record<string, unknown>;
      const rb = decideBody.rollback_summary as ReturnType<typeof buildRollbackSummary>;
      assert.equal(rb.rollbackNeeded, true);
      assert.equal(rb.rollbackAvailable, true);
      assert.match(rb.rollbackCommand, /\/v1\/engineering\/rollback/);
      assert.match(rb.gitFallbackCommand || "", /git checkout abc1234/);
      assert.ok(rb.failingSuites.includes("phase5-check"));
      assert.ok(rb.failingSuites.includes("unit-tests"));

      // 5. Rollback restores file and logs audit event
      const rbRes = await fetch(`${base}/rollback`, { method: "POST" });
      assert.equal(rbRes.status, 200);
      const rbBody = (await rbRes.json()) as { restored_files: string[] };
      assert.deepEqual(rbBody.restored_files, ["index.ts"]);

      const entries = audit.list({ limit: 20 });
      const actions = entries.map((e) => e.action);
      assert.ok(actions.includes("engineering_diff_preview"));
      assert.ok(actions.includes("engineering_task_start"));
      assert.ok(actions.includes("engineering_verification_failed"));
      assert.ok(actions.includes("engineering_rollback"));
    } finally {
      server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Phase 6 — Web intelligence & grounded research", () => {
  it("routes comparison, docs lookup, and external GitHub repo queries to WEB_RESEARCH", () => {
    for (const q of [
      "compare React vs Vue",
      "FastAPI vs Flask",
      "look up docs for Vite",
      "analyze https://github.com/vercel/next.js",
    ]) {
      const intent = classifyIntent(q);
      assert.equal(intent.category, "WEB_RESEARCH", `Expected WEB_RESEARCH for "${q}", got ${intent.category}`);
    }
  });

  it("enforces timeout and returns honest unavailable without fabricating citations", async () => {
    const start = Date.now();
    const res = await runGroundedWebResearch({
      query: "latest Node.js LTS release",
      language: "en-IN",
      timeoutMs: 60,
      interactionRunner: async () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ output_text: "late" }), 500);
        }),
    });
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 400, `Expected fast timeout, took ${elapsed}ms`);
    assert.equal(res.source, "unavailable");
    assert.equal(res.errorCode, "timeout");
    assert.deepEqual(res.sources, []);
    assert.match(res.answer, /timed out/i);
  });

  it("falls back cleanly on rate limit (429) without fabricated sources", async () => {
    const res = await runGroundedWebResearch({
      query: "React 19 release notes",
      language: "en-IN",
      timeoutMs: 2000,
      interactionRunner: async () => {
        throw new Error("429 RESOURCE_EXHAUSTED: quota exceeded");
      },
    });
    assert.equal(res.source, "unavailable");
    assert.equal(res.errorCode, "rate_limited");
    assert.deepEqual(res.sources, []);
    assert.match(res.answer, /rate-limited/i);
  });

  it("respects AbortSignal cancellation cleanly", async () => {
    const ac = new AbortController();
    ac.abort();
    const res = await runGroundedWebResearch({
      query: "Vite docs",
      language: "en-IN",
      signal: ac.signal,
      interactionRunner: async () => ({ output_text: "should not run" }),
    });
    assert.equal(res.source, "unavailable");
    assert.equal(res.errorCode, "aborted");
    assert.deepEqual(res.sources, []);
  });

  it("extracts and sanitizes grounded citations (dedup + blocks unsafe schemes)", async () => {
    const res = await runGroundedWebResearch({
      query: "Vite vs Webpack",
      language: "en-IN",
      timeoutMs: 2000,
      interactionRunner: async () => ({
        output_text: "Vite uses native ESM in dev for faster cold starts.",
        steps: [
          {
            type: "model_output",
            content: [
              {
                type: "text",
                annotations: [
                  { type: "url_citation", url: "https://vite.dev/guide/", title: "Vite Guide" },
                  { type: "url_citation", url: "https://vite.dev/guide/", title: "Duplicate" },
                  { type: "url_citation", url: "javascript:alert(1)", title: "Evil" },
                  { type: "url_citation", url: "https://webpack.js.org/", title: "Webpack Docs" },
                ],
              },
            ],
          },
        ],
      }),
    });
    assert.equal(res.source, "gemini");
    assert.equal(res.sources.length, 2);
    assert.deepEqual(res.sources, [
      { url: "https://vite.dev/guide/", title: "Vite Guide" },
      { url: "https://webpack.js.org/", title: "Webpack Docs" },
    ]);
  });

  it("returns unconfigured error when GEMINI_API_KEY is absent", async () => {
    const prev = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      const res = await runGroundedWebResearch({
        query: "TypeScript 5 release",
        language: "en-IN",
      });
      assert.equal(res.source, "unavailable");
      assert.equal(res.errorCode, "unconfigured");
      assert.deepEqual(res.sources, []);
    } finally {
      if (prev !== undefined) process.env.GEMINI_API_KEY = prev;
    }
  });
});
