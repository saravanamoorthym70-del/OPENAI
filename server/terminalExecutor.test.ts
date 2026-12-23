import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PermissionManager } from "./permissionManager.ts";
import { TerminalExecutor, buildSanitizedChildEnv, classifyTerminalCommand } from "./terminalExecutor.ts";

function setupEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-term-"));
  const pm = new PermissionManager({ persistPath: null });
  const executor = new TerminalExecutor({ allowedRoots: [root], permissionManager: pm });
  return { root, pm, executor, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("TerminalExecutor runs autonomous Level 1 inspection and dev read commands cleanly with shell=False", async () => {
  const { root, executor, cleanup } = setupEnv();
  try {
    const file = path.join(root, "note.txt");
    fs.writeFileSync(file, "hello ultron\n", "utf8");

    const pwd = await executor.execute({ userId: "u1", command: "pwd", cwd: root });
    assert.equal(pwd.ok, true);
    assert.equal(pwd.outcome, "completed");
    assert.equal(pwd.stdout.trim(), fs.realpathSync(root));

    // Shell metacharacters in args are NOT interpreted (shell=False)
    const echo = await executor.execute({ userId: "u1", command: "echo", args: ["hi; whoami && id"], cwd: root });
    assert.equal(echo.ok, true);
    assert.equal(echo.stdout.trim(), "hi; whoami && id");

    const cat = await executor.execute({ userId: "u1", command: "cat", args: [file], cwd: root });
    assert.equal(cat.ok, true);
    assert.equal(cat.stdout, "hello ultron\n");
  } finally {
    cleanup();
  }
});

test("TerminalExecutor hard-blocks Level 3 bypasses, credential reads, destructive Git, and symlink escapes", async () => {
  const { root, executor, cleanup } = setupEnv();
  try {
    const envFile = path.join(root, ".env");
    fs.writeFileSync(envFile, "GEMINI_API_KEY=secret123456\n", "utf8");
    const symLink = path.join(root, "harmless.txt");
    fs.symlinkSync(envFile, symLink);

    const blockedCases: Array<[string, string[]]> = [
      ["sudo", ["ls"]],
      ["su", ["-"]],
      ["bash", ["-c", "echo pwn"]],
      ["sh", ["-c", "echo pwn"]],
      ["mkfs.ext4", ["/dev/sda1"]],
      ["dd", ["if=/dev/zero", "of=/dev/sda"]],
      ["rm", ["-rf", "/"]],
      ["rm", ["-rf", "~"]],
      ["rm", ["-rf", "*"]],
      ["ufw", ["disable"]],
      ["iptables", ["-F"]],
      ["systemctl", ["disable", "apparmor"]],
      ["systemctl", ["stop", "openultron-ydotoold.service"]],
      ["git", ["push", "--force", "origin", "main"]],
      ["git", ["reset", "--hard", "HEAD~1"]],
      ["git", ["clean", "-fd"]],
      ["git", ["branch", "-D", "main"]],
      ["git", ["-c", "core.sshCommand=sh", "status"]],
      ["find", [".", "-exec", "whoami", ";"]],
      ["chmod", ["4755", "a.sh"]],
      ["chmod", ["777", "a.sh"]],
      ["env", []],
      ["printenv", []],
      ["cat", [envFile]],
      ["cat", [symLink]],
      ["cat", ["/etc/shadow"]],
      ["python3", ["-c", "import os; os.system('id')"]],
      ["shutdown", ["-h", "now"]],
      ["ls;id", []],
    ];

    for (const [cmd, args] of blockedCases) {
      const res = await executor.execute({ userId: "admin", role: "admin", command: cmd, args, cwd: root });
      assert.equal(res.ok, false, `Expected hard-block for ${cmd} ${args.join(" ")}`);
      assert.equal(res.status, 403, `Expected 403 for ${cmd} ${args.join(" ")}`);
      assert.equal(res.outcome, "blocked");
    }

    // cwd outside allowed roots must be blocked
    const outside = await executor.execute({ userId: "u1", command: "ls", cwd: "/etc" });
    assert.equal(outside.ok, false);
    assert.equal(outside.status, 403);
  } finally {
    cleanup();
  }
});

test("TerminalExecutor gates mutating commands with SHA-256 bound single-use approval and cross-user isolation", async () => {
  const { root, executor, cleanup } = setupEnv();
  try {
    const newDir = path.join(root, "created-via-term");
    const first = await executor.execute({ userId: "alice", command: "mkdir", args: [newDir], cwd: root });
    assert.equal(first.ok, false);
    assert.equal(first.status, 409);
    assert.equal(first.outcome, "approval_required");
    assert.ok(first.approval?.id);

    // Bob cannot approve Alice's request
    const bobTry = executor.decideApproval({ approvalId: first.approval!.id, userId: "bob", decision: "approve" });
    assert.equal(bobTry.ok, false);
    assert.equal(bobTry.status, 403);

    // Alice approves
    const approved = executor.decideApproval({ approvalId: first.approval!.id, userId: "alice", decision: "approve" });
    assert.equal(approved.ok, true);

    // Parameter tampering rejected
    const tampered = await executor.execute({
      userId: "alice",
      command: "mkdir",
      args: [path.join(root, "other-dir")],
      cwd: root,
      approvalId: first.approval!.id,
    });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.status, 409);

    // Exact approved command succeeds
    const execOk = await executor.execute({
      userId: "alice",
      command: "mkdir",
      args: [newDir],
      cwd: root,
      approvalId: first.approval!.id,
    });
    assert.equal(execOk.ok, true);
    assert.equal(fs.existsSync(newDir), true);

    // Replay rejected
    const replay = await executor.execute({
      userId: "alice",
      command: "mkdir",
      args: [newDir],
      cwd: root,
      approvalId: first.approval!.id,
    });
    assert.equal(replay.ok, false);
    assert.equal(replay.status, 409);
  } finally {
    cleanup();
  }
});

test("TerminalExecutor redacts secrets in stdout and strips secret env vars, enforces timeout, and cancels active jobs", async () => {
  const { root, pm, executor, cleanup } = setupEnv();
  try {
    // Environment sanitization
    const sanitized = buildSanitizedChildEnv({
      PATH: "/usr/bin",
      GEMINI_API_KEY: "AIzaSyFakeKey12345678901234567890",
      NVIDIA_API_KEY_1: "nvapi-fake1234567890123456789012345",
      ULTRON_AGENT_TOKEN: "secret-token",
    });
    assert.equal(sanitized.GEMINI_API_KEY, undefined);
    assert.equal(sanitized.NVIDIA_API_KEY_1, undefined);
    assert.equal(sanitized.ULTRON_AGENT_TOKEN, undefined);
    assert.equal(sanitized.PATH, "/usr/bin");

    // Output redaction
    const echoSecret = await executor.execute({
      userId: "alice",
      command: "echo",
      args: ["leaked api_key=sk-abcdefghijklmnop1234"],
      cwd: root,
    });
    assert.equal(echoSecret.ok, true);
    assert.ok(!echoSecret.stdout.includes("sk-abcdefghijklmnop1234"));
    assert.ok(echoSecret.stdout.includes("[REDACTED"));

    // Grant dev mutate; inline node -e remains strictly gated with per-action approval_required
    assert.equal(pm.grantScope({ userId: "alice", role: "user", scope: "terminal.dev_mutate" }).ok, true);
    const nodeEvalGated = await executor.execute({
      userId: "alice",
      command: "node",
      args: ["-e", "setTimeout(() => {}, 10000)"],
      cwd: root,
      timeoutMs: 600,
    });
    assert.equal(nodeEvalGated.ok, false);
    assert.equal(nodeEvalGated.outcome, "approval_required");

    // Verify timeout enforcement with explicit per-action approval token
    assert.ok(nodeEvalGated.approval?.id);
    const decidedTimeout = executor.decideApproval({ userId: "alice", approvalId: nodeEvalGated.approval.id, decision: "approve" });
    assert.equal(decidedTimeout.ok, true);
    const timedOut = await executor.execute({
      userId: "alice",
      command: "node",
      args: ["-e", "setTimeout(() => {}, 10000)"],
      cwd: root,
      timeoutMs: 600,
      approvalId: nodeEvalGated.approval.id,
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.outcome, "timed_out");

    // Verify cancellation via cancelAllForUser with explicit per-action approval token
    const cancelGate = await executor.execute({
      userId: "alice",
      command: "node",
      args: ["-e", "setTimeout(() => {}, 10000)"],
      cwd: root,
      timeoutMs: 10_000,
    });
    assert.equal(cancelGate.outcome, "approval_required");
    assert.ok(cancelGate.approval?.id);
    assert.equal(executor.decideApproval({ userId: "alice", approvalId: cancelGate.approval.id, decision: "approve" }).ok, true);
    const runningPromise = executor.execute({
      userId: "alice",
      command: "node",
      args: ["-e", "setTimeout(() => {}, 10000)"],
      cwd: root,
      timeoutMs: 10_000,
      approvalId: cancelGate.approval.id,
    });
    await new Promise((r) => setTimeout(r, 150));
    const cancelledCount = executor.cancelAllForUser("alice");
    assert.equal(cancelledCount, 1);
    const cancelRes = await runningPromise;
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.outcome, "cancelled");

    // Classification sanity check
    const cls = classifyTerminalCommand({ command: "git", args: ["status"], cwd: root, allowedRoots: [root] });
    assert.equal(cls.level, 1);
    assert.equal(cls.scope, "terminal.dev_read");
  } finally {
    cleanup();
  }
});
