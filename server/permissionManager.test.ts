import assert from "node:assert/strict";
import test from "node:test";
import {
  PermissionManager,
  classifyTerminalCommand,
} from "./permissionManager.ts";

test("PermissionManager enforces Level 1 autonomous, Level 2 confirmation, and Level 3 restricted", () => {
  const pm = new PermissionManager();

  // Level 1 autonomous
  const read = pm.evaluate("u1", "list_directory", { path: "~" });
  assert.equal(read.allowed, true);
  assert.equal(read.level, "autonomous");
  assert.equal(read.requiresConfirmation, false);
  assert.equal(read.hardBlocked, false);

  const openApp = pm.evaluate("u1", "open_application", { app: "firefox" });
  assert.equal(openApp.allowed, true);
  assert.equal(openApp.level, "autonomous");

  // Level 2 confirmation
  const del = pm.evaluate("u1", "delete_file", { path: "~/notes.txt" });
  assert.equal(del.allowed, false);
  assert.equal(del.level, "confirmation");
  assert.equal(del.requiresConfirmation, true);
  assert.equal(del.hardBlocked, false);

  // Overwrite escalates create_file / copy_file to Level 2
  const overwrite = pm.evaluate("u1", "copy_file", { source: "~/a", destination: "~/b", overwrite: true });
  assert.equal(overwrite.allowed, false);
  assert.equal(overwrite.level, "confirmation");
  assert.equal(overwrite.requiresConfirmation, true);

  // Level 3 hard-blocked — cannot be authorized by runtime toggle
  assert.equal(pm.setScope("u1", "terminal", { enabled: true, maxLevel: "restricted" }).ok, false);
  const shell = pm.evaluate("u1", "shell_execute", { command: "ls" });
  assert.equal(shell.allowed, false);
  assert.equal(shell.level, "restricted");
  assert.equal(shell.hardBlocked, true);

  const secretPath = pm.evaluate("u1", "read_file", { path: "~/.ssh/id_rsa" });
  assert.equal(secretPath.allowed, false);
  assert.equal(secretPath.level, "restricted");
  assert.equal(secretPath.hardBlocked, true);
});

test("PermissionManager isolates scopes per user and supports revoke / revoke-all", () => {
  const pm = new PermissionManager();

  pm.setScope("alice", "filesystem", { enabled: false });
  assert.equal(pm.evaluate("alice", "list_directory", { path: "~" }).allowed, false);
  // Bob is unaffected (session isolation)
  assert.equal(pm.evaluate("bob", "list_directory", { path: "~" }).allowed, true);

  pm.revokeAll("bob");
  const bobState = pm.getPermissions("bob");
  assert.ok(bobState.scopes.every((s) => s.enabled === false));
  assert.equal(pm.evaluate("bob", "open_application", { app: "firefox" }).allowed, false);
  assert.ok(bobState.audit.length > 0);
});

test("classifyTerminalCommand blocks bypass attempts, shell wrappers, and destructive ops", () => {
  // Autonomous Level 1
  assert.equal(classifyTerminalCommand(["git", "status"]).level, "autonomous");
  assert.equal(classifyTerminalCommand(["ls", "-la"]).level, "autonomous");
  assert.equal(classifyTerminalCommand(["systemctl", "--user", "status", "pipewire"]).level, "autonomous");
  assert.equal(classifyTerminalCommand(["npm", "test"]).level, "autonomous");

  // Confirmation Level 2
  assert.equal(classifyTerminalCommand(["git", "push", "origin", "main"]).level, "confirmation");
  assert.equal(classifyTerminalCommand(["systemctl", "restart", "nginx"]).level, "confirmation");
  assert.equal(classifyTerminalCommand(["find", ".", "-delete"]).level, "confirmation");

  // Restricted Level 3 (hard-blocked)
  assert.equal(classifyTerminalCommand(["bash", "-c", "ls"]).level, "restricted");
  assert.equal(classifyTerminalCommand(["sudo", "ls"]).level, "restricted");
  assert.equal(classifyTerminalCommand(["rm", "-rf", "/"]).level, "restricted");
  assert.equal(classifyTerminalCommand(["mkfs.ext4", "/dev/sda1"]).level, "restricted");
  assert.equal(classifyTerminalCommand(["cat", "/etc/shadow"]).level, "restricted");
  assert.equal(classifyTerminalCommand(["cat", ".env"]).level, "restricted");
  assert.equal(classifyTerminalCommand(["git", "push", "--force"]).level, "restricted");
  assert.equal(classifyTerminalCommand(["git", "reset", "--hard"]).level, "restricted");
  assert.equal(classifyTerminalCommand(["chmod", "777", "script.sh"]).level, "restricted");
});

test("PermissionManager redacts secrets in audit entries", () => {
  const pm = new PermissionManager();
  pm.evaluate("u1", "run_terminal_command", { argv: ["echo", "nvapi-1234567890abcdefghijklmnop"] });
  const perms = pm.getPermissions("u1");
  const serialized = JSON.stringify(perms.audit);
  assert.equal(serialized.includes("nvapi-1234567890abcdefghijklmnop"), false);
});
