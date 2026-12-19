import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyPatchWithBackup,
  previewPatch,
  readWorkspaceFile,
  resolveSafeWorkspacePath,
  rollbackBackup,
  runAllowlistedCheck,
} from "./developerMode.ts";

test("resolveSafeWorkspacePath blocks traversal, .env, keys, and internal directories", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-dev-test-"));
  try {
    assert.equal(resolveSafeWorkspacePath(root, "../etc/passwd").ok, false);
    assert.equal(resolveSafeWorkspacePath(root, ".env").ok, false);
    assert.equal(resolveSafeWorkspacePath(root, ".env.local").ok, false);
    assert.equal(resolveSafeWorkspacePath(root, "secrets/server.pem").ok, false);
    assert.equal(resolveSafeWorkspacePath(root, "node_modules/pkg/index.js").ok, false);
    assert.equal(resolveSafeWorkspacePath(root, "agent-pairing.json").ok, false);
    assert.equal(resolveSafeWorkspacePath(root, "src/index.ts").ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("previewPatch, SHA-256 guarded applyPatchWithBackup, and rollbackBackup round-trip safely", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-dev-patch-"));
  try {
    const file = path.join(root, "hello.txt");
    fs.writeFileSync(file, "line 1\nline 2\n", "utf8");

    const preview = previewPatch(root, "hello.txt", "line 1\nline TWO\n");
    assert.equal(preview.ok, true);
    assert.ok(preview.diff?.includes("-line 2"));
    assert.ok(preview.diff?.includes("+line TWO"));

    // Wrong SHA must be rejected
    const badApply = applyPatchWithBackup(root, "hello.txt", "bad", "0000");
    assert.equal(badApply.ok, false);

    // Matching SHA succeeds and writes backup
    const applied = applyPatchWithBackup(root, "hello.txt", "line 1\nline TWO\n", preview.currentSha256);
    assert.equal(applied.ok, true);
    assert.ok(applied.backupId);
    assert.equal(fs.readFileSync(file, "utf8"), "line 1\nline TWO\n");

    // Read returns updated redacted content
    const read = readWorkspaceFile(root, "hello.txt");
    assert.equal(read.ok, true);
    assert.equal(read.content, "line 1\nline TWO\n");

    // Rollback restores original file contents
    const rb = rollbackBackup(root, applied.backupId!);
    assert.equal(rb.ok, true);
    assert.equal(fs.readFileSync(file, "utf8"), "line 1\nline 2\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("runAllowlistedCheck rejects arbitrary shell commands", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-dev-chk-"));
  try {
    const res = await runAllowlistedCheck(root, "rm -rf /");
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, -1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
