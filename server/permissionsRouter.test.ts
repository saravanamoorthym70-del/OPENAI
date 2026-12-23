import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { AuditLogger, SessionAuthManager } from "./security.ts";
import { PermissionManager } from "./permissionManager.ts";
import { TerminalExecutor } from "./terminalExecutor.ts";
import { createPermissionsRouter } from "./permissionsRouter.ts";

async function withServer(fn: (ctx: {
  baseUrl: string;
  adminToken: string;
  userToken: string;
  root: string;
}) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-api-"));
  const auditLogger = new AuditLogger({ persistPath: null });
  const auth = new SessionAuthManager({ persistPath: null, requireAuth: true });
  const adminSetup = await auth.setupFirstAdmin({ username: "admin", password: "StrongAdminPassword!1", displayName: "Admin" });
  assert.equal(adminSetup.ok, true);
  const createdUser = await auth.createUser({ username: "alice", password: "StrongAlicePassword!1", role: "user" });
  assert.equal(createdUser.ok, true);
  const userLogin = await auth.login("alice", "StrongAlicePassword!1");
  assert.equal(userLogin.ok, true);

  const permissionManager = new PermissionManager({ persistPath: null, auditLogger });
  const terminalExecutor = new TerminalExecutor({ allowedRoots: [root], permissionManager, auditLogger });
  const routers = createPermissionsRouter({
    permissionManager,
    terminalExecutor,
    auditLogger,
    allowedRoots: [root],
    isLocalAgentConnected: () => false,
  });

  const app = express();
  app.use(express.json());
  app.use("/v1", auth.middleware);
  app.use("/v1/permissions", routers.permissionsRouter);
  app.use("/v1/capabilities", routers.capabilitiesRouter);
  app.use("/v1/terminal", routers.terminalRouter);
  app.use("/v1/system", routers.systemToolsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  try {
    await fn({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      adminToken: adminSetup.token!,
      userToken: userLogin.token!,
      root,
    });
  } finally {
    terminalExecutor.cancelAllForUser();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("permissions, capabilities, terminal, and system API enforce auth, isolation, Level 3 hard-blocks, and grant lifecycle", async () => {
  await withServer(async ({ baseUrl, adminToken, userToken, root }) => {
    // 1. Unauthenticated requests rejected with 401
    const unauth = await fetch(`${baseUrl}/v1/permissions`);
    assert.equal(unauth.status, 401);
    const unauthReg = await fetch(`${baseUrl}/v1/capabilities/registry`);
    assert.equal(unauthReg.status, 401);

    // 2. Authenticated GET /v1/permissions and /v1/capabilities/registry
    const permRes = await fetch(`${baseUrl}/v1/permissions`, {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    assert.equal(permRes.status, 200);
    const permJson = (await permRes.json()) as {
      levels: Record<string, string>;
      scopes: Array<{ scope: string; enabled: boolean; maxLevel: string }>;
      audit: unknown[];
      scopeDefinitions: Record<string, unknown>;
    };
    assert.deepEqual(Object.keys(permJson.levels).sort(), ["autonomous", "confirmation", "restricted"]);
    assert.ok(Array.isArray(permJson.scopes) && permJson.scopes.length > 0);
    assert.ok(permJson.scopeDefinitions && typeof permJson.scopeDefinitions === "object");

    const regRes = await fetch(`${baseUrl}/v1/capabilities/registry`, {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    assert.equal(regRes.status, 200);
    const regJson = (await regRes.json()) as Array<{ tool: string; scope: string; level: string }>;
    assert.ok(Array.isArray(regJson) && regJson.length > 0);
    assert.ok(regJson.filter((e) => e.level === "restricted").length >= 1);

    // 3. Admin CANNOT grant Level 3 scope via API
    const grantL3 = await fetch(`${baseUrl}/v1/permissions/grant`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ scope: "system.root_shell" }),
    });
    assert.equal(grantL3.status, 403);

    // 4. Grant -> use -> cross-user isolation -> revoke-all lifecycle
    const srcFile = path.join(root, "doc.txt");
    const dstFile = path.join(root, "doc-copy.txt");
    fs.writeFileSync(srcFile, "content", "utf8");

    const beforeGrant = await fetch(`${baseUrl}/v1/system/tools/copy_file`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${userToken}` },
      body: JSON.stringify({ source: srcFile, destination: dstFile }),
    });
    assert.equal(beforeGrant.status, 409);
    const beforeJson = (await beforeGrant.json()) as { approval: { id: string } };
    assert.ok(beforeJson.approval?.id);

    const grantOk = await fetch(`${baseUrl}/v1/permissions/grant`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${userToken}` },
      body: JSON.stringify({ scope: "filesystem.write", ttlMs: 120_000 }),
    });
    assert.equal(grantOk.status, 200);

    // Approve parameter-bound single-use approval token for user
    const approveCopy = await fetch(`${baseUrl}/v1/system/approvals/${beforeJson.approval.id}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${userToken}` },
      body: JSON.stringify({ decision: "approve" }),
    });
    assert.equal(approveCopy.status, 200);

    // Admin cannot reuse user's approval token for their own copy
    const adminBorrow = await fetch(`${baseUrl}/v1/system/tools/copy_file`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ source: srcFile, destination: dstFile, approvalId: beforeJson.approval.id }),
    });
    assert.equal(adminBorrow.status, 403);

    const afterGrant = await fetch(`${baseUrl}/v1/system/tools/copy_file`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${userToken}` },
      body: JSON.stringify({ source: srcFile, destination: dstFile, approvalId: beforeJson.approval.id }),
    });
    assert.equal(afterGrant.status, 200);
    assert.equal(fs.existsSync(dstFile), true);

    // Admin does not inherit user's grant
    const adminCopy = await fetch(`${baseUrl}/v1/system/tools/copy_file`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ source: srcFile, destination: path.join(root, "admin-copy.txt") }),
    });
    assert.equal(adminCopy.status, 409);

    // Revoke-all removes user's grants
    const revAll = await fetch(`${baseUrl}/v1/permissions/revoke-all`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${userToken}` },
      body: JSON.stringify({}),
    });
    assert.equal(revAll.status, 200);
    const revJson = (await revAll.json()) as { ok: boolean; scopes: Array<{ enabled: boolean }> };
    assert.equal(revJson.ok, true);
    assert.ok(Array.isArray(revJson.scopes) && revJson.scopes.every((s) => !s.enabled));

    // 5. Terminal endpoint allows autonomous pwd and blocks sudo
    const termOk = await fetch(`${baseUrl}/v1/terminal/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${userToken}` },
      body: JSON.stringify({ command: "pwd", cwd: root }),
    });
    assert.equal(termOk.status, 200);

    const termBlock = await fetch(`${baseUrl}/v1/terminal/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ command: "sudo", args: ["id"], cwd: root }),
    });
    assert.equal(termBlock.status, 403);
  });
});

test("parameterized :scope endpoints support domain and granular scopes and hard-block Level 3", async () => {
  await withServer(async ({ baseUrl, adminToken, userToken }) => {
    const fsDomain = await fetch(`${baseUrl}/v1/permissions/filesystem`, {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    assert.equal(fsDomain.status, 200);
    const fsJson = (await fsDomain.json()) as { scope: string };
    assert.equal(fsJson.scope, "filesystem");

    const writeScope = await fetch(`${baseUrl}/v1/permissions/filesystem.write`, {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    assert.equal(writeScope.status, 200);
    const writeJson = (await writeScope.json()) as {
      scope: string;
      definition: { level?: number; activeGrant?: boolean } | null;
    };
    assert.equal(writeJson.scope, "filesystem.write");
    assert.equal(Boolean(writeJson.definition?.activeGrant), false);

    const grantWrite = await fetch(`${baseUrl}/v1/permissions/filesystem.write/grant`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${userToken}` },
      body: JSON.stringify({ ttlMs: 60_000, reason: "temp write test" }),
    });
    assert.equal(grantWrite.status, 200);

    const permAfter = await fetch(`${baseUrl}/v1/permissions`, {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    const permAfterJson = (await permAfter.json()) as {
      scopes: Array<{ scope: string; enabled: boolean; maxLevel: string }>;
    };
    assert.ok(
      permAfterJson.scopes.some((s) => s.scope === "filesystem" && s.enabled),
    );

    const revokeWrite = await fetch(`${baseUrl}/v1/permissions/filesystem.write/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${userToken}` },
    });
    assert.equal(revokeWrite.status, 200);

    const grantL3Param = await fetch(`${baseUrl}/v1/permissions/system.root_shell/grant`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ ttlMs: 60_000 }),
    });
    assert.equal(grantL3Param.status, 403);

    const regRes = await fetch(`${baseUrl}/v1/capabilities/registry`, {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    const regJson = (await regRes.json()) as Array<{ tool: string }>;
    assert.ok(Array.isArray(regJson) && regJson.some((e) => e.tool === "run_terminal_command"));
  });
});
