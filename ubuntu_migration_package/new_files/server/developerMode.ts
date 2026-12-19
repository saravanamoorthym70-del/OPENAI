import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { redactSecrets } from "./safety.ts";

const execFileAsync = promisify(execFile);

const BLOCKED_DIR_NAMES = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  ".ultron",
]);

const BLOCKED_FILE_RE =
  /(?:^\.env(?:\.|$)|\.pem$|\.key$|\.p12$|\.pfx$|^id_rsa|^id_ed25519|agent-pairing\.json$|users\.json$|memory-store\.json$|audit\.jsonl$|\.credentials\.json$)/i;

const MAX_READ_BYTES = 64 * 1024;

export interface SafePathResult {
  ok: boolean;
  absolutePath?: string;
  relativePath?: string;
  error?: string;
}

export function resolveSafeWorkspacePath(root: string, rawRelPath: string): SafePathResult {
  const workspaceRoot = path.resolve(root);
  const relInput = String(rawRelPath || ".").trim().replace(/^\/+/, "");
  if (relInput.includes("\0")) {
    return { ok: false, error: "Invalid null byte in path." };
  }
  const candidate = path.resolve(workspaceRoot, relInput || ".");
  if (candidate !== workspaceRoot && !candidate.startsWith(`${workspaceRoot}${path.sep}`)) {
    return { ok: false, error: "Path escapes the workspace root." };
  }
  const relativePath = path.relative(workspaceRoot, candidate) || ".";
  const segments = relativePath.split(path.sep).filter(Boolean);
  for (const seg of segments) {
    if (seg === "..") {
      return { ok: false, error: "Parent directory traversal is blocked." };
    }
    if (BLOCKED_DIR_NAMES.has(seg)) {
      return { ok: false, error: `Access to directory "${seg}" is blocked by policy.` };
    }
  }
  const baseName = segments[segments.length - 1] ?? "";
  if (baseName && BLOCKED_FILE_RE.test(baseName)) {
    return { ok: false, error: `Access to sensitive file "${baseName}" is blocked.` };
  }

  // Symlink escape guard when target already exists
  if (fs.existsSync(candidate)) {
    try {
      const realTarget = fs.realpathSync(candidate);
      const realRoot = fs.realpathSync(workspaceRoot);
      if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
        return { ok: false, error: "Symlink resolves outside the workspace root." };
      }
    } catch {
      return { ok: false, error: "Failed to verify real path." };
    }
  }

  return { ok: true, absolutePath: candidate, relativePath };
}

export async function getRepoStatus(root: string): Promise<{
  workspaceRoot: string;
  isGitRepo: boolean;
  branch?: string;
  changes: string[];
  topLevelEntries: string[];
  note?: string;
}> {
  const workspaceRoot = path.resolve(root);
  const topLevelEntries = fs
    .readdirSync(workspaceRoot, { withFileTypes: true })
    .filter((d) => !BLOCKED_DIR_NAMES.has(d.name) && !BLOCKED_FILE_RE.test(d.name))
    .map((d) => (d.isDirectory() ? `${d.name}/` : d.name))
    .sort()
    .slice(0, 80);

  const gitDir = path.join(workspaceRoot, ".git");
  if (!fs.existsSync(gitDir)) {
    return {
      workspaceRoot,
      isGitRepo: false,
      changes: [],
      topLevelEntries,
      note: "This workspace is not initialized as a Git repository.",
    };
  }

  try {
    const { stdout } = await execFileAsync("git", ["status", "--short", "--branch"], {
      cwd: workspaceRoot,
      shell: false,
      timeout: 5000,
      maxBuffer: 256 * 1024,
    });
    const lines = stdout.split(/\r?\n/).filter(Boolean);
    const branch = lines[0]?.startsWith("## ") ? lines[0].slice(3).trim() : "unknown";
    const changes = lines.slice(1).map((l) => redactSecrets(l)).slice(0, 100);
    return { workspaceRoot, isGitRepo: true, branch, changes, topLevelEntries };
  } catch (err) {
    return {
      workspaceRoot,
      isGitRepo: true,
      changes: [],
      topLevelEntries,
      note: err instanceof Error ? err.message : "Failed to run git status.",
    };
  }
}

export function listWorkspaceFiles(
  root: string,
  subDir = ".",
  limit = 120,
): { ok: boolean; files?: string[]; error?: string } {
  const checked = resolveSafeWorkspacePath(root, subDir);
  if (!checked.ok || !checked.absolutePath) {
    return { ok: false, error: checked.error };
  }
  if (!fs.existsSync(checked.absolutePath) || !fs.statSync(checked.absolutePath).isDirectory()) {
    return { ok: false, error: "Directory not found." };
  }
  const files: string[] = [];
  const cap = Math.max(1, Math.min(300, limit));
  const walk = (dir: string, depth: number) => {
    if (files.length >= cap || depth > 4) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const ent of entries) {
      if (files.length >= cap) return;
      if (BLOCKED_DIR_NAMES.has(ent.name) || BLOCKED_FILE_RE.test(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(path.resolve(root), full);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        files.push(rel);
      }
    }
  };
  walk(checked.absolutePath, 0);
  return { ok: true, files };
}

export function readWorkspaceFile(
  root: string,
  relPath: string,
): { ok: boolean; path?: string; content?: string; sha256?: string; truncated?: boolean; error?: string } {
  const checked = resolveSafeWorkspacePath(root, relPath);
  if (!checked.ok || !checked.absolutePath || !checked.relativePath || checked.relativePath === ".") {
    return { ok: false, error: checked.error || "Please provide a relative file path." };
  }
  if (!fs.existsSync(checked.absolutePath) || !fs.statSync(checked.absolutePath).isFile()) {
    return { ok: false, error: "File not found." };
  }
  const buf = fs.readFileSync(checked.absolutePath);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  const truncated = buf.byteLength > MAX_READ_BYTES;
  const text = buf.subarray(0, MAX_READ_BYTES).toString("utf8");
  return {
    ok: true,
    path: checked.relativePath,
    content: redactSecrets(text),
    sha256,
    truncated,
  };
}

export function buildUnifiedDiff(relPath: string, before: string, after: string): string {
  const aLines = before.split("\n");
  const bLines = after.split("\n");
  const out: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`];
  const max = Math.max(aLines.length, bLines.length);
  let changes = 0;
  for (let i = 0; i < max; i += 1) {
    const a = aLines[i];
    const b = bLines[i];
    if (a === b) {
      if (changes < 120 && (aLines[i - 1] !== bLines[i - 1] || aLines[i + 1] !== bLines[i + 1])) {
        out.push(` ${a ?? ""}`);
      }
      continue;
    }
    changes += 1;
    if (changes > 200) {
      out.push("... (diff truncated)");
      break;
    }
    if (a !== undefined) out.push(`-${redactSecrets(a)}`);
    if (b !== undefined) out.push(`+${redactSecrets(b)}`);
  }
  return out.join("\n");
}

export function previewPatch(
  root: string,
  relPath: string,
  newContent: string,
): { ok: boolean; path?: string; diff?: string; currentSha256?: string; error?: string } {
  const checked = resolveSafeWorkspacePath(root, relPath);
  if (!checked.ok || !checked.absolutePath || !checked.relativePath || checked.relativePath === ".") {
    return { ok: false, error: checked.error || "Invalid relative file path." };
  }
  const before = fs.existsSync(checked.absolutePath)
    ? fs.readFileSync(checked.absolutePath, "utf8")
    : "";
  const currentSha256 = crypto.createHash("sha256").update(before, "utf8").digest("hex");
  return {
    ok: true,
    path: checked.relativePath,
    currentSha256,
    diff: buildUnifiedDiff(checked.relativePath, before, newContent),
  };
}

function backupDir(root: string): string {
  return path.join(path.resolve(root), ".ultron", "dev-backups");
}

export function applyPatchWithBackup(
  root: string,
  relPath: string,
  newContent: string,
  expectedSha256?: string,
): { ok: boolean; path?: string; backupId?: string; diff?: string; error?: string } {
  const checked = resolveSafeWorkspacePath(root, relPath);
  if (!checked.ok || !checked.absolutePath || !checked.relativePath || checked.relativePath === ".") {
    return { ok: false, error: checked.error || "Invalid relative file path." };
  }
  const existed = fs.existsSync(checked.absolutePath);
  const before = existed ? fs.readFileSync(checked.absolutePath, "utf8") : "";
  const currentSha256 = crypto.createHash("sha256").update(before, "utf8").digest("hex");
  if (expectedSha256 && expectedSha256 !== currentSha256) {
    return { ok: false, error: "File changed since preview (SHA-256 mismatch). Re-preview before applying." };
  }

  const backupId = `bak_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  const dir = backupDir(root);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const metaPath = path.join(dir, `${backupId}.json`);
  const payload = JSON.stringify({
    backupId,
    relativePath: checked.relativePath,
    existed,
    before,
    createdAt: Date.now(),
  });
  const fd = fs.openSync(metaPath, "w", 0o600);
  try {
    fs.writeFileSync(fd, payload, "utf8");
  } finally {
    fs.closeSync(fd);
  }

  fs.mkdirSync(path.dirname(checked.absolutePath), { recursive: true });
  fs.writeFileSync(checked.absolutePath, newContent, "utf8");

  return {
    ok: true,
    path: checked.relativePath,
    backupId,
    diff: buildUnifiedDiff(checked.relativePath, before, newContent),
  };
}

export function rollbackBackup(
  root: string,
  backupId: string,
): { ok: boolean; path?: string; error?: string } {
  if (!/^bak_[a-zA-Z0-9_-]{4,40}$/.test(backupId)) {
    return { ok: false, error: "Invalid backup ID format." };
  }
  const metaPath = path.join(backupDir(root), `${backupId}.json`);
  if (!fs.existsSync(metaPath)) {
    return { ok: false, error: "Backup not found." };
  }
  const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
    relativePath: string;
    existed: boolean;
    before: string;
  };
  const checked = resolveSafeWorkspacePath(root, parsed.relativePath);
  if (!checked.ok || !checked.absolutePath) {
    return { ok: false, error: checked.error || "Invalid backup target path." };
  }
  if (parsed.existed) {
    fs.writeFileSync(checked.absolutePath, parsed.before, "utf8");
  } else if (fs.existsSync(checked.absolutePath)) {
    fs.unlinkSync(checked.absolutePath);
  }
  return { ok: true, path: checked.relativePath };
}

export function listBackups(root: string): Array<{ backupId: string; relativePath: string; createdAt: number }> {
  const dir = backupDir(root);
  if (!fs.existsSync(dir)) return [];
  const out: Array<{ backupId: string; relativePath: string; createdAt: number }> = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as {
        backupId?: string;
        relativePath?: string;
        createdAt?: number;
      };
      if (parsed.backupId && parsed.relativePath) {
        out.push({
          backupId: parsed.backupId,
          relativePath: parsed.relativePath,
          createdAt: parsed.createdAt ?? 0,
        });
      }
    } catch {
      // Skip invalid backup metadata
    }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt).slice(0, 30);
}

export type AllowlistedCheck = "lint" | "build" | "test_server" | "test_frontend" | "test_python";

const ALLOWLISTED_CHECK_COMMANDS: Record<AllowlistedCheck, { cmd: string; args: string[]; cwdRel?: string }> = {
  lint: { cmd: "npm", args: ["run", "lint"] },
  build: { cmd: "npm", args: ["run", "build"] },
  test_server: {
    cmd: "node",
    args: [
      "--experimental-strip-types",
      "--test",
      "server/intentRouter.test.ts",
      "server/safety.test.ts",
      "server/desktopEngine.test.ts",
      "server/voiceCommandRouter.test.ts",
      "server/memoryStore.test.ts",
      "server/security.test.ts",
      "server/developerMode.test.ts",
    ],
  },
  test_frontend: { cmd: "npm", args: ["--prefix", "frontend", "run", "test", "--", "--run"] },
  test_python: { cmd: "python3", args: ["-m", "unittest", "discover", "-s", "local_agent", "-p", "test_*.py"] },
};

export async function runAllowlistedCheck(
  root: string,
  check: string,
): Promise<{ ok: boolean; check: string; exitCode: number; output: string; durationMs: number }> {
  if (!(check in ALLOWLISTED_CHECK_COMMANDS)) {
    return {
      ok: false,
      check,
      exitCode: -1,
      output: `Check "${check}" is not in the allowlist. Allowed: ${Object.keys(ALLOWLISTED_CHECK_COMMANDS).join(", ")}.`,
      durationMs: 0,
    };
  }
  const spec = ALLOWLISTED_CHECK_COMMANDS[check as AllowlistedCheck];
  const started = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(spec.cmd, spec.args, {
      cwd: path.resolve(root),
      shell: false,
      timeout: 60_000,
      maxBuffer: 512 * 1024,
      env: {
        ...process.env,
        ULTRON_DISABLE_PERSISTED_PAIRING: "1",
        ULTRON_EPHEMERAL_TOKEN: "1",
        ULTRON_EPHEMERAL_MEMORY: "1",
        ULTRON_EPHEMERAL_AUTH: "1",
        ULTRON_EPHEMERAL_AUDIT: "1",
      },
    });
    const combined = redactSecrets(`${stdout}\n${stderr}`.trim()).slice(-12_000);
    return { ok: true, check, exitCode: 0, output: combined, durationMs: Date.now() - started };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    const combined = redactSecrets(`${e.stdout || ""}\n${e.stderr || ""}\n${e.message || ""}`.trim()).slice(-12_000);
    return {
      ok: false,
      check,
      exitCode: typeof e.code === "number" ? e.code : 1,
      output: combined,
      durationMs: Date.now() - started,
    };
  }
}
