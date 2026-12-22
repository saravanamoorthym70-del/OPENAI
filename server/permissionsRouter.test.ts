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
    const permJson = (await permRes.json()) as { ok: boolean; levels: unknown[]; activeGrants: unknown[] };
    assert.equal(permJson.ok, true);
    assert.equal(permJson.levels.length, 3);
    assert.equal(permJson.activeGrants.length, 0);

    const regRes = await fetch(`${baseUrl}/v1/capabilities/registry`, {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    assert.equal(regRes.status, 200);
    const regJson = (await regRes.json()) as { ok: boolean; summary: { level3Restricted: number } };
    assert.equal(regJson.ok, true);
    assert.ok(regJson.summary.level3Restricted >= 7);

    // 3. Admin CANNOT grant Level 3 scope via API
    const grantL3 = await fetch(`${baseUrl}/v1/permissions/grant`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ scope: "system.disk_destroy" }),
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

    const grantOk = await fetch(`${baseUrl}/v1/permissions/grant`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${userToken}` },
      body: JSON.stringify({ scope: "fs.copy", ttlMs: 120_000 }),
    });
    assert.equal(grantOk.status, 200);

    const afterGrant = await fetch(`${baseUrl}/v1/system/tools/copy_file`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${userToken}` },
      body: JSON.stringify({ source: srcFile, destination: dstFile }),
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
    const revJson = (await revAll.json()) as { revokedCount: number };
    assert.equal(revJson.revokedCount, 1);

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
    const fsJson = (await fsDomain.json()) as { ok: boolean; kind: string; scopes: Array<{ scope: string }> };
    assert.equal(fsJson.ok, true);
    assert.equal(fsJson.kind, "domain");
    assert.ok(fsJson.scopes.some((s) => s.scope === "fs.copy"));

    const copyScope = await fetch(`${baseUrl}/v1/permissions/fs.copy`, {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    assert.equal(copyScope.status, 200);
    const copyJson = (await copyScope.json()) as {
      ok: boolean;
      kind: string;
      scope: string;
      definition: { activeGrant: boolean };
    };
    assert.equal(copyJson.ok, true);
    assert.equal(copyJson.kind, "scope");
    assert.equal(copyJson.scope, "fs.copy");
    assert.equal(copyJson.definition.activeGrant, false);

    const grantCopy = await fetch(`${baseUrl}/v1/permissions/fs.copy/grant`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${userToken}` },
      body: JSON.stringify({ ttlMs: 60_000, reason: "temp copy test" }),
    });
    assert.equal(grantCopy.status, 200);

    const copyAfter = await fetch(`${baseUrl}/v1/permissions/fs.copy`, {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    const copyAfterJson = (await copyAfter.json()) as { definition: { activeGrant: boolean } };
    assert.equal(copyAfterJson.definition.activeGrant, true);

    const revokeCopy = await fetch(`${baseUrl}/v1/permissions/fs.copy/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${userToken}` },
    });
    assert.equal(revokeCopy.status, 200);

    const grantL3Param = await fetch(`${baseUrl}/v1/permissions/system.root_shell/grant`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ ttlMs: 60_000 }),
    });
    assert.equal(grantL3Param.status, 403);

    const regRes = await fetch(`${baseUrl}/v1/capabilities/registry`, {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    const regJson = (await regRes.json()) as { entries: Array<{ name: string }> };
    assert.ok(regJson.entries.some((e) => e.name === "run_terminal_command"));
  });
});
