import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import express, { type Request, type Response, type NextFunction } from "express";
import { createPhoneCompanionRouter, getLanCompanionUrl } from "./phoneCompanion.ts";

function startTestServer() {
  const app = express();
  app.use(express.json());

  const approvals = new Map<string, { id: string; userId: string; status: string; toolId: string; reason: string }>([
    ["ap-1", { id: "ap-1", userId: "alice", status: "pending", toolId: "download_file", reason: "Download test" }],
    ["ap-2", { id: "ap-2", userId: "bob", status: "pending", toolId: "install_package", reason: "Install pkg" }],
  ]);

  const fakeAuth = (req: Request, res: Response, next: NextFunction) => {
    const auth = String(req.headers.authorization || "");
    if (auth === "Bearer alice-token") {
      (req as Request & { userId?: string }).userId = "alice";
      return next();
    }
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  };

  app.use(
    "/companion",
    createPhoneCompanionRouter({
      authMiddleware: fakeAuth,
      getUserId: (req) => (req as Request & { userId?: string }).userId || "",
      getWorkersStatus: async () => ({ ok: true, running: ["downloads"], queue_count: 1 }),
      getWorkersEvents: async () => ({ ok: true, events: [{ summary: "Build finished with 0 errors." }], count: 1 }),
      listPendingApprovals: (userId) => [...approvals.values()].filter((a) => a.userId === userId && a.status === "pending"),
      decideApproval: (userId, id, decision) => {
        const entry = approvals.get(id);
        if (!entry || entry.userId !== userId) return { ok: false, status: 404, error: "Not found" };
        if (entry.status !== "pending") return { ok: false, status: 409, error: "Already resolved" };
        entry.status = decision === "approve" ? "approved" : "rejected";
        return { ok: true, status: 200, approved: decision === "approve", denied: decision === "reject" };
      },
      runRoutine: async (_userId, name) => ({ ok: true, status: 200, detail: `Ran ${name}` }),
      stopAll: async () => ({ ok: true, detail: "Stopped" }),
    }),
  );

  return new Promise<{ server: http.Server; baseUrl: string }>((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test("GET /companion serves responsive mobile HTML with no hardcoded secrets", async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    const resp = await fetch(`${baseUrl}/companion`);
    assert.equal(resp.status, 200);
    const html = await resp.text();
    assert.match(html, /viewport/i);
    assert.match(html, /OpenUltron Remote/i);
    assert.match(html, /sessionStorage/);
    assert.doesNotMatch(html, /AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|alice-token/);
    const lan = getLanCompanionUrl(3000);
    if (lan !== null) {
      assert.match(lan, /^http:\/\/\d+\.\d+\.\d+\.\d+:3000\/companion$/);
    }
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Companion API enforces 401 auth, 403 foreign Origin, 404 cross-user isolation, and 409 resolved conflict", async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    // Unauthenticated endpoints must return 401
    for (const [method, p] of [
      ["GET", "/companion/api/workers/status"],
      ["GET", "/companion/api/workers/events"],
      ["GET", "/companion/api/approvals"],
      ["POST", "/companion/api/approvals/ap-1/approve"],
      ["POST", "/companion/api/routines/coding_mode"],
      ["POST", "/companion/api/stop-all"],
    ] as const) {
      const res = await fetch(`${baseUrl}${p}`, { method });
      assert.equal(res.status, 401, `Expected 401 for ${method} ${p}`);
    }

    // Foreign Origin must be rejected with 403
    const badOrigin = await fetch(`${baseUrl}/companion/api/workers/status`, {
      headers: { Authorization: "Bearer alice-token", Origin: "https://evil.example" },
    });
    assert.equal(badOrigin.status, 403);

    // Authenticated user sees only own approvals
    const listResp = await fetch(`${baseUrl}/companion/api/approvals`, {
      headers: { Authorization: "Bearer alice-token" },
    });
    assert.equal(listResp.status, 200);
    const listJson = (await listResp.json()) as { actions: Array<{ id: string }> };
    assert.deepEqual(listJson.actions.map((a) => a.id), ["ap-1"]);

    // Cross-user approval attempt returns 404
    const crossResp = await fetch(`${baseUrl}/companion/api/approvals/ap-2/approve`, {
      method: "POST",
      headers: { Authorization: "Bearer alice-token" },
    });
    assert.equal(crossResp.status, 404);

    // First approve succeeds (200), second returns 409
    const okResp = await fetch(`${baseUrl}/companion/api/approvals/ap-1/approve`, {
      method: "POST",
      headers: { Authorization: "Bearer alice-token" },
    });
    assert.equal(okResp.status, 200);

    const conflictResp = await fetch(`${baseUrl}/companion/api/approvals/ap-1/approve`, {
      method: "POST",
      headers: { Authorization: "Bearer alice-token" },
    });
    assert.equal(conflictResp.status, 409);

    // Stop-all & routine work when authenticated
    const routineResp = await fetch(`${baseUrl}/companion/api/routines/coding_mode`, {
      method: "POST",
      headers: { Authorization: "Bearer alice-token" },
    });
    assert.equal(routineResp.status, 200);

    const stopResp = await fetch(`${baseUrl}/companion/api/stop-all`, {
      method: "POST",
      headers: { Authorization: "Bearer alice-token" },
    });
    assert.equal(stopResp.status, 200);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
