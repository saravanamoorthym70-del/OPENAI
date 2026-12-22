import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { redactSecrets } from "./safety.ts";

const execFileAsync = promisify(execFile);

export const SYSTEM_TOOL_NAMES = [
  "list_directory",
  "search_files",
  "copy_file",
  "make_directory",
  "list_processes",
  "list_services",
  "get_installed_apps",
] as const;

export type SystemToolName = (typeof SYSTEM_TOOL_NAMES)[number];

const BLOCKED_DIR_NAMES = new Set([
  "node_modules",
  ".git",
  "__pycache__",
  ".ssh",
  ".gnupg",
]);

const SENSITIVE_FILE_RE =
  /(?:^\.env(?:\.|$)|^secrets\.env$|\.pem$|\.key$|\.p12$|\.pfx$|^id_rsa|^id_ed25519|^id_ecdsa|agent-pairing\.json$|users\.json$|memory-store\.json$|audit\.jsonl$|permissions\.json$|\.credentials\.json$|login data$|key4\.db$|logins\.json$)/i;

const PROTECTED_WRITE_RE =
  /(?:^|\/)(?:src\/ultron(?:\/|$)|scripts\/start-ultron-linux\.sh$|openultron-ydotoold\.service$|\.env(?:\.|$)|secrets\.env$)/i;

const MAX_COPY_BYTES = 25 * 1024 * 1024; // 25 MiB cap

export interface ConfinedPathResult {
  ok: boolean;
  resolved?: string;
  root?: string;
  error?: string;
}

function realpathSafe(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    const parent = path.dirname(p);
    if (parent && parent !== p) {
      try {
        return path.join(fs.realpathSync(parent), path.basename(p));
      } catch {
        return path.resolve(p);
      }
    }
    return path.resolve(p);
  }
}

export function resolveConfinedSystemPath(
  rawPath: string,
  allowedRoots: string[],
  options: { forWrite?: boolean; allowRootItself?: boolean } = {},
): ConfinedPathResult {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    return { ok: false, error: "Path must be a non-empty string without null bytes." };
  }
  const roots = allowedRoots.map((r) => path.resolve(r));
  if (roots.length === 0) {
    return { ok: false, error: "No allowed root directories are configured." };
  }

  let input = rawPath.trim();
  if (input === "~") {
    input = os.homedir();
  } else if (input.startsWith("~/")) {
    input = path.join(os.homedir(), input.slice(2));
  }

  const candidate = path.isAbsolute(input) ? path.resolve(input) : path.resolve(roots[0], input);
  const rawSegments = input.split(/[\\/]+/);
  if (rawSegments.includes("..")) {
    return { ok: false, error: "Parent directory traversal ('..') is blocked." };
  }

  const resolved = realpathSafe(candidate);
  const realRoots = roots.map((r) => realpathSafe(r));
  const matchedRoot = realRoots.find((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`));
  if (!matchedRoot) {
    return { ok: false, error: "Path is outside allowed workspace/home directories." };
  }

  if (!options.allowRootItself && resolved === matchedRoot) {
    return { ok: false, error: "Operation cannot target an allowed root directory itself." };
  }

  const baseName = path.basename(resolved);
  const segments = path.relative(matchedRoot, resolved).split(path.sep).filter(Boolean);
  if (segments.some((s) => s === ".ssh" || s === ".gnupg")) {
    return { ok: false, error: "Access to sensitive key directory is blocked." };
  }
  if (baseName && SENSITIVE_FILE_RE.test(baseName)) {
    return { ok: false, error: `Access to sensitive file "${baseName}" is blocked.` };
  }

  if (options.forWrite) {
    const normalizedRel = path.relative(matchedRoot, resolved).replace(/\\/g, "/");
    if (PROTECTED_WRITE_RE.test(normalizedRel) || PROTECTED_WRITE_RE.test(resolved.replace(/\\/g, "/"))) {
      return { ok: false, error: `Writing to protected path "${normalizedRel || baseName}" is blocked.` };
    }
  }

  return { ok: true, resolved, root: matchedRoot };
}

export function listDirectoryTool(
  args: Record<string, unknown>,
  allowedRoots: string[],
): { ok: boolean; path?: string; entries?: Array<{ name: string; path: string; type: "file" | "directory" | "other"; sizeBytes?: number; modifiedTs?: number }>; error?: string } {
  const rawPath = typeof args.path === "string" && args.path.trim() ? args.path : allowedRoots[0];
  const checked = resolveConfinedSystemPath(rawPath, allowedRoots, { allowRootItself: true });
  if (!checked.ok || !checked.resolved) {
    return { ok: false, error: checked.error };
  }
  if (!fs.existsSync(checked.resolved)) {
    return { ok: false, error: "Directory does not exist." };
  }
  const st = fs.statSync(checked.resolved);
  if (!st.isDirectory()) {
    return { ok: false, error: "Target path is not a directory." };
  }

  const showHidden = args.showHidden === true;
  const limit = Math.max(1, Math.min(500, typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.round(args.limit) : 100));

  const dirents = fs.readdirSync(checked.resolved, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const entries: Array<{ name: string; path: string; type: "file" | "directory" | "other"; sizeBytes?: number; modifiedTs?: number }> = [];

  for (const ent of dirents) {
    if (entries.length >= limit) break;
    if (!showHidden && ent.name.startsWith(".")) continue;
    if (SENSITIVE_FILE_RE.test(ent.name) || ent.name === ".ssh" || ent.name === ".gnupg") continue;
    const full = path.join(checked.resolved, ent.name);
    const item: { name: string; path: string; type: "file" | "directory" | "other"; sizeBytes?: number; modifiedTs?: number } = {
      name: ent.name,
      path: full,
      type: ent.isDirectory() ? "directory" : ent.isFile() ? "file" : "other",
    };
    try {
      const est = fs.statSync(full);
      item.sizeBytes = ent.isFile() ? est.size : undefined;
      item.modifiedTs = Math.floor(est.mtimeMs / 1000);
    } catch {
      // Skip stat metadata if unreadable
    }
    entries.push(item);
  }

  return { ok: true, path: checked.resolved, entries };
}

export function searchFilesTool(
  args: Record<string, unknown>,
  allowedRoots: string[],
): { ok: boolean; path?: string; matches?: Array<{ name: string; path: string; sizeBytes: number; modifiedTs: number }>; truncated?: boolean; error?: string } {
  const rawPath = typeof args.path === "string" && args.path.trim() ? args.path : allowedRoots[0];
  const checked = resolveConfinedSystemPath(rawPath, allowedRoots, { allowRootItself: true });
  if (!checked.ok || !checked.resolved || !checked.root) {
    return { ok: false, error: checked.error };
  }
  if (!fs.existsSync(checked.resolved) || !fs.statSync(checked.resolved).isDirectory()) {
    return { ok: false, error: "Search directory does not exist." };
  }

  const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
  const extension = typeof args.extension === "string" ? args.extension.trim().toLowerCase().replace(/^\.?/, ".") : "";
  const extFilter = extension === "." ? "" : extension;
  if (!query && !extFilter) {
    return { ok: false, error: "search_files requires a non-empty 'query' or 'extension'." };
  }

  const maxDepth = Math.max(0, Math.min(8, typeof args.maxDepth === "number" && Number.isFinite(args.maxDepth) ? Math.round(args.maxDepth) : 4));
  const limit = Math.max(1, Math.min(200, typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.round(args.limit) : 50));

  const matches: Array<{ name: string; path: string; sizeBytes: number; modifiedTs: number }> = [];
  let truncated = false;
  let scanned = 0;
  const maxScanned = 5000;

  const walk = (dir: string, depth: number) => {
    if (matches.length >= limit || depth > maxDepth || scanned >= maxScanned) {
      if (scanned >= maxScanned || matches.length >= limit) truncated = true;
      return;
    }
    let dirents: fs.Dirent[] = [];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const ent of dirents) {
      scanned += 1;
      if (matches.length >= limit || scanned >= maxScanned) {
        truncated = true;
        return;
      }
      if (BLOCKED_DIR_NAMES.has(ent.name) || SENSITIVE_FILE_RE.test(ent.name)) continue;
      if (ent.isSymbolicLink()) continue; // Do not follow symlinks during recursive search
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        const lower = ent.name.toLowerCase();
        const matchQ = !query || lower.includes(query);
        const matchExt = !extFilter || lower.endsWith(extFilter);
        if (matchQ && matchExt) {
          try {
            const st = fs.statSync(full);
            matches.push({
              name: ent.name,
              path: full,
              sizeBytes: st.size,
              modifiedTs: Math.floor(st.mtimeMs / 1000),
            });
          } catch {
            // Skip unreadable entry
          }
        }
      }
    }
  };

  walk(checked.resolved, 0);
  return { ok: true, path: checked.resolved, matches, truncated };
}

export function copyFileTool(
  args: Record<string, unknown>,
  allowedRoots: string[],
): { ok: boolean; source?: string; destination?: string; sizeBytes?: number; overwritten?: boolean; error?: string } {
  const srcCheck = resolveConfinedSystemPath(String(args.source || ""), allowedRoots, { forWrite: false });
  if (!srcCheck.ok || !srcCheck.resolved) {
    return { ok: false, error: srcCheck.error || "Invalid source path." };
  }
  const dstCheck = resolveConfinedSystemPath(String(args.destination || ""), allowedRoots, { forWrite: true });
  if (!dstCheck.ok || !dstCheck.resolved) {
    return { ok: false, error: dstCheck.error || "Invalid destination path." };
  }
  if (!fs.existsSync(srcCheck.resolved)) {
    return { ok: false, error: "Source file does not exist." };
  }
  const srcStat = fs.statSync(srcCheck.resolved);
  if (!srcStat.isFile()) {
    return { ok: false, error: "copy_file only supports regular files." };
  }
  if (srcStat.size > MAX_COPY_BYTES) {
    return { ok: false, error: `Source file exceeds ${MAX_COPY_BYTES} byte copy limit.` };
  }

  let finalDest = dstCheck.resolved;
  if (fs.existsSync(finalDest) && fs.statSync(finalDest).isDirectory()) {
    const insideDest = resolveConfinedSystemPath(
      path.join(finalDest, path.basename(srcCheck.resolved)),
      allowedRoots,
      { forWrite: true },
    );
    if (!insideDest.ok || !insideDest.resolved) {
      return { ok: false, error: insideDest.error || "Invalid destination target." };
    }
    finalDest = insideDest.resolved;
  }

  const overwrite = args.overwrite === true;
  const existed = fs.existsSync(finalDest);
  if (existed && !overwrite) {
    return { ok: false, error: "Destination already exists. Set overwrite: true with explicit approval to replace it." };
  }
  fs.mkdirSync(path.dirname(finalDest), { recursive: true });
  fs.copyFileSync(srcCheck.resolved, finalDest);
  const dstStat = fs.statSync(finalDest);
  return {
    ok: dstStat.size === srcStat.size,
    source: srcCheck.resolved,
    destination: finalDest,
    sizeBytes: dstStat.size,
    overwritten: existed && overwrite,
  };
}

export function makeDirectoryTool(
  args: Record<string, unknown>,
  allowedRoots: string[],
): { ok: boolean; path?: string; created?: boolean; error?: string } {
  const checked = resolveConfinedSystemPath(String(args.path || ""), allowedRoots, { forWrite: true });
  if (!checked.ok || !checked.resolved) {
    return { ok: false, error: checked.error || "Invalid directory path." };
  }
  const parents = args.parents !== false;
  if (fs.existsSync(checked.resolved)) {
    if (fs.statSync(checked.resolved).isDirectory()) {
      return { ok: true, path: checked.resolved, created: false };
    }
    return { ok: false, error: "A file already exists at the requested directory path." };
  }
  fs.mkdirSync(checked.resolved, { recursive: parents });
  return { ok: fs.statSync(checked.resolved).isDirectory(), path: checked.resolved, created: true };
}

export async function listProcessesTool(
  args: Record<string, unknown>,
): Promise<{ ok: boolean; processes?: Array<{ pid: number; cpu: string; mem: string; command: string }>; error?: string }> {
  const filter = typeof args.filter === "string" ? args.filter.trim().toLowerCase() : "";
  const limit = Math.max(1, Math.min(200, typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.round(args.limit) : 50));
  try {
    const { stdout } = await execFileAsync(
      "ps",
      ["-eo", "pid=,pcpu=,pmem=,comm="],
      { shell: false, timeout: 4000, maxBuffer: 256 * 1024 },
    );
    const processes: Array<{ pid: number; cpu: string; mem: string; command: string }> = [];
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
      if (!m) continue;
      const command = redactSecrets(m[4].trim());
      if (filter && !command.toLowerCase().includes(filter)) continue;
      processes.push({
        pid: Number(m[1]),
        cpu: m[2],
        mem: m[3],
        command,
      });
      if (processes.length >= limit) break;
    }
    return { ok: true, processes };
  } catch (err) {
    return { ok: false, error: redactSecrets(err instanceof Error ? err.message : "Failed to list processes.") };
  }
}

export async function listServicesTool(
  args: Record<string, unknown>,
): Promise<{ ok: boolean; scope?: string; services?: Array<{ unit: string; load: string; active: string; sub: string; description: string }>; note?: string; error?: string }> {
  const scope = args.scope === "user" ? "user" : "system";
  const filter = typeof args.filter === "string" ? args.filter.trim().toLowerCase() : "";
  const limit = Math.max(1, Math.min(200, typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.round(args.limit) : 60));

  const cmdArgs = scope === "user"
    ? ["--user", "list-units", "--type=service", "--all", "--no-pager", "--no-legend"]
    : ["list-units", "--type=service", "--all", "--no-pager", "--no-legend"];

  try {
    const { stdout } = await execFileAsync("systemctl", cmdArgs, {
      shell: false,
      timeout: 5000,
      maxBuffer: 512 * 1024,
    });
    const services: Array<{ unit: string; load: string; active: string; sub: string; description: string }> = [];
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.replace(/^●\s*/, "").trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 4) continue;
      const unit = parts[0];
      const description = redactSecrets(parts.slice(4).join(" "));
      if (filter && !unit.toLowerCase().includes(filter) && !description.toLowerCase().includes(filter)) continue;
      services.push({
        unit,
        load: parts[1],
        active: parts[2],
        sub: parts[3],
        description,
      });
      if (services.length >= limit) break;
    }
    return { ok: true, scope, services };
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : "systemctl unavailable.");
    return { ok: true, scope, services: [], note: `systemd services unavailable in this environment: ${msg}` };
  }
}

export async function getInstalledAppsTool(
  args: Record<string, unknown>,
): Promise<{ ok: boolean; apps?: Array<{ name: string; desktopId: string; source: string }>; error?: string }> {
  const filter = typeof args.filter === "string" ? args.filter.trim().toLowerCase() : "";
  const limit = Math.max(1, Math.min(250, typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.round(args.limit) : 80));

  const seen = new Set<string>();
  const apps: Array<{ name: string; desktopId: string; source: string }> = [];

  const appDirs = [
    path.join(os.homedir(), ".local", "share", "applications"),
    "/usr/local/share/applications",
    "/usr/share/applications",
    "/var/lib/snapd/desktop/applications",
    "/var/lib/flatpak/exports/share/applications",
  ];

  for (const dir of appDirs) {
    if (!fs.existsSync(dir)) continue;
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of names) {
      if (!file.endsWith(".desktop")) continue;
      if (seen.has(file)) continue;
      const full = path.join(dir, file);
      try {
        const text = fs.readFileSync(full, "utf8");
        if (/^NoDisplay\s*=\s*true/im.test(text) || /^Hidden\s*=\s*true/im.test(text)) continue;
        const nameMatch = /^Name=(.+)$/m.exec(text);
        const appName = nameMatch ? nameMatch[1].trim() : file.replace(/\.desktop$/, "");
        if (filter && !appName.toLowerCase().includes(filter) && !file.toLowerCase().includes(filter)) continue;
        seen.add(file);
        apps.push({ name: appName, desktopId: file, source: path.basename(dir) });
        if (apps.length >= limit) {
          return { ok: true, apps: apps.sort((a, b) => a.name.localeCompare(b.name)) };
        }
      } catch {
        continue;
      }
    }
  }

  return { ok: true, apps: apps.sort((a, b) => a.name.localeCompare(b.name)) };
}

export async function executeSystemTool(
  tool: SystemToolName,
  args: Record<string, unknown>,
  allowedRoots: string[],
): Promise<Record<string, unknown>> {
  switch (tool) {
    case "list_directory":
      return listDirectoryTool(args, allowedRoots);
    case "search_files":
      return searchFilesTool(args, allowedRoots);
    case "copy_file":
      return copyFileTool(args, allowedRoots);
    case "make_directory":
      return makeDirectoryTool(args, allowedRoots);
    case "list_processes":
      return await listProcessesTool(args);
    case "list_services":
      return await listServicesTool(args);
    case "get_installed_apps":
      return await getInstalledAppsTool(args);
  }
}
