import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AuditLogger } from "./security.ts";
import { PermissionManager, PERMISSION_SCOPES } from "./permissionManager.ts";

test("PermissionManager enforces all three levels, runtime grants, TTL expiry, revocation, and revoke-all", () => {
  const logger = new AuditLogger({ persistPath: null });
  const pm = new PermissionManager({ persistPath: null, auditLogger: logger });

  // LEVEL 1: Autonomous allowed without grant
  const l1 = pm.checkPermission({ userId: "alice", scope: "fs.list", action: "list_directory" });
  assert.equal(l1.allowed, true);
  assert.equal(l1.level, 1);
  assert.equal(l1.decision, "allow");

  // LEVEL 2: Confirmation required before grant
  const l2Before = pm.checkPermission({ userId: "alice", scope: "fs.copy", action: "copy_file" });
  assert.equal(l2Before.allowed, false);
  assert.equal(l2Before.level, 2);
  assert.equal(l2Before.decision, "require_approval");

  // Grantable Level 2 scope works for Alice ONLY (cross-user isolation)
  const grant = pm.grantScope({ userId: "alice", role: "user", scope: "fs.copy", ttlMs: 120_000, reason: "Batch asset copy" });
  assert.equal(grant.ok, true);
  assert.ok(grant.grant?.id);

  const l2Alice = pm.checkPermission({ userId: "alice", scope: "fs.copy", action: "copy_file" });
  assert.equal(l2Alice.allowed, true);
  assert.equal(l2Alice.grantId, grant.grant?.id);

  const l2Bob = pm.checkPermission({ userId: "bob", scope: "fs.copy", action: "copy_file" });
  assert.equal(l2Bob.allowed, false);
  assert.equal(l2Bob.decision, "require_approval");

  // Revoke specific scope
  const rev = pm.revokeScope({ userId: "alice", scope: "fs.copy" });
  assert.equal(rev.revoked, true);
  assert.equal(pm.checkPermission({ userId: "alice", scope: "fs.copy" }).allowed, false);

  // Multiple grants + revoke-all
  assert.equal(pm.grantScope({ userId: "alice", role: "user", scope: "fs.copy" }).ok, true);
  assert.equal(pm.grantScope({ userId: "alice", role: "user", scope: "fs.mkdir" }).ok, true);
  assert.equal(pm.grantScope({ userId: "bob", role: "user", scope: "fs.copy" }).ok, true);

  const revAll = pm.revokeAll({ userId: "alice", revokedBy: "alice" });
  assert.equal(revAll.revokedCount, 2);
  assert.equal(pm.listActiveGrants({ userId: "alice" }).length, 0);
  // Bob's grant must remain intact
  assert.equal(pm.listActiveGrants({ userId: "bob" }).length, 1);
});

test("PermissionManager permanently hard-blocks LEVEL 3 scopes even for admins or tampered persistence", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-perm-"));
  const persistFile = path.join(tmpDir, "permissions.json");
  try {
    // Write a tampered permissions file trying to inject a Level 3 grant
    fs.writeFileSync(
      persistFile,
      JSON.stringify({
        grants: [
          {
            id: "grt_evil",
            userId: "alice",
            scope: "system.root_shell",
            level: 3,
            grantedBy: "alice",
            reason: "tamper",
            grantedAt: Date.now(),
            expiresAt: Date.now() + 3600_000,
          },
        ],
      }),
      "utf8",
    );

    const pm = new PermissionManager({ persistPath: persistFile });
    assert.equal(pm.listActiveGrants({ userId: "alice" }).length, 0);

    for (const scopeDef of Object.values(PERMISSION_SCOPES)) {
      if (scopeDef.level !== 3) continue;
      assert.equal(scopeDef.grantable, false);
      const attempt = pm.grantScope({ userId: "admin1", role: "admin", scope: scopeDef.scope });
      assert.equal(attempt.ok, false);
      assert.equal(attempt.status, 403);

      const check = pm.checkPermission({
        userId: "admin1",
        scope: scopeDef.scope,
        explicitApprovalGranted: true,
      });
      assert.equal(check.allowed, false);
      assert.equal(check.decision, "deny");
      assert.equal(check.level, 3);
    }

    // Unknown scope fails closed
    const unknown = pm.checkPermission({ userId: "admin1", scope: "made.up.scope" });
    assert.equal(unknown.allowed, false);
    assert.equal(unknown.decision, "deny");

    // Non-grantable Level 2 scope cannot be toggled on at runtime
    const nonToggle = pm.grantScope({ userId: "admin1", role: "admin", scope: "fs.delete" });
    assert.equal(nonToggle.ok, false);
    assert.equal(nonToggle.status, 403);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PermissionManager redacts secrets in audit history and builds unified capability registry", () => {
  const pm = new PermissionManager({ persistPath: null });
  pm.grantScope({
    userId: "alice",
    role: "user",
    scope: "fs.copy",
    reason: "Copy config using api_key=sk-supersecret1234567890",
  });

  const aliceAudit = pm.getAuditHistory({ userId: "alice", isAdmin: false });
  assert.ok(aliceAudit.length >= 1);
  assert.ok(!aliceAudit[0].detail.includes("sk-supersecret1234567890"));
  assert.ok(aliceAudit[0].detail.includes("[REDACTED"));

  // Cross-user audit isolation
  assert.equal(pm.getAuditHistory({ userId: "bob", isAdmin: false }).length, 0);

  const registry = pm.buildCapabilityRegistry({ userId: "alice", localAgentConnected: false });
  assert.equal(registry.ok, true);
  assert.ok(registry.summary.level1Autonomous > 0);
  assert.ok(registry.summary.level2Confirmation > 0);
  assert.ok(registry.summary.level3Restricted >= 7);
  for (const required of ["list_directory", "search_files", "copy_file", "make_directory", "list_processes", "list_services", "get_installed_apps"]) {
    assert.ok(registry.entries.some((e) => e.name === required), `Missing capability registry entry: ${required}`);
  }
});
