import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalStringify, redactSecrets } from "./safety.ts";
import type { PermissionLevel, PermissionManager } from "./permissionManager.ts";
import type { AuditLogger } from "./security.ts";

export interface TerminalClassification {
  level: PermissionLevel;
  scope: string;
  reason: string;
  commandBase: string;
  normalizedCwd?: string;
}

export interface TerminalExecutionRequest {
  userId: string;
  role?: "admin" | "user";
  command: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  approvalId?: string;
  signal?: AbortSignal;
}

export interface TerminalJobSummary {
  jobId: string;
  userId: string;
  command: string;
  args: string[];
  cwd: string;
  level: PermissionLevel;
  scope: string;
  status: "running" | "completed" | "failed" | "timed_out" | "cancelled" | "blocked" | "approval_required";
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  error?: string;
}

export interface TerminalApprovalRecord {
  id: string;
  userId: string;
  command: string;
  args: string[];
  cwd: string;
  scope: string;
  level: PermissionLevel;
  reason: string;
  actionHash: string;
  createdAt: number;
  expiresAt: number;
  status: "pending" | "approved" | "rejected" | "expired" | "consumed";
}

export interface TerminalExecutionResult {
  ok: boolean;
  status: number;
  outcome:
    | "completed"
    | "failed"
    | "timed_out"
    | "cancelled"
    | "blocked"
    | "approval_required"
    | "invalid";
  jobId?: string;
  command: string;
  args: string[];
  cwd?: string;
  classification?: TerminalClassification;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  approval?: TerminalApprovalRecord;
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 120_000;
const MAX_STDOUT_BYTES = 128 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_ARGS_COUNT = 64;
const MAX_ARG_LENGTH = 2048;
const MAX_CONCURRENT_JOBS_PER_USER = 4;
const APPROVAL_TTL_MS = 5 * 60 * 1000;

const SHELL_INTERPRETERS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "csh",
  "tcsh",
  "ksh",
  "ash",
  "eval",
  "exec",
  "source",
]);

const PRIVILEGE_ESCALATION_BINARIES = new Set([
  "sudo",
  "su",
  "pkexec",
  "doas",
  "visudo",
  "gksudo",
  "kdesudo",
  "newgrp",
  "sg",
  "setcap",
  "nsenter",
  "unshare",
  "chroot",
  "chown",
  "chgrp",
  "usermod",
  "useradd",
  "userdel",
  "groupadd",
  "groupmod",
  "groupdel",
  "passwd",
  "chpasswd",
]);

const DISK_DESTROY_BINARIES = new Set([
  "mkfs",
  "mkfs.ext4",
  "mkfs.ext3",
  "mkfs.ext2",
  "mkfs.xfs",
  "mkfs.btrfs",
  "mkfs.vfat",
  "mkfs.ntfs",
  "mke2fs",
  "fdisk",
  "sfdisk",
  "gdisk",
  "parted",
  "gparted",
  "cfdisk",
  "dd",
  "shred",
  "wipefs",
  "blkdiscard",
  "cryptsetup",
  "lvremove",
  "vgremove",
  "pvremove",
  "zpool",
  "badblocks",
]);

const SECURITY_CONTROL_BINARIES = new Set([
  "ufw",
  "iptables",
  "ip6tables",
  "nft",
  "firewall-cmd",
  "aa-disable",
  "aa-complain",
  "aa-enforce",
  "setenforce",
  "chcon",
  "sysctl",
  "setfacl",
]);

const CREDENTIAL_BINARIES = new Set([
  "secret-tool",
  "kwalletcli",
  "ssh-add",
  "ssh-keygen",
  "printenv",
  "env",
  "export",
]);

const KERNEL_POWER_BINARIES = new Set([
  "shutdown",
  "reboot",
  "poweroff",
  "halt",
  "init",
  "telinit",
  "rmmod",
  "insmod",
  "modprobe",
  "mount",
  "umount",
  "crontab",
  "at",
]);

const AUTONOMOUS_INSPECT_BINARIES = new Set([
  "ls",
  "pwd",
  "whoami",
  "id",
  "uname",
  "hostname",
  "date",
  "uptime",
  "df",
  "free",
  "nproc",
  "lscpu",
  "lsblk",
  "ps",
  "which",
  "whereis",
  "wc",
  "sort",
  "uniq",
  "diff",
  "stat",
  "file",
  "du",
  "echo",
  "printf",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "lsb_release",
  "cat",
  "head",
  "tail",
  "grep",
  "rg",
  "tree",
  "find",
  "journalctl",
  "ss",
]);

const MUTATING_DEV_BINARIES = new Set([
  "npm",
  "npx",
  "bun",
  "pnpm",
  "yarn",
  "node",
  "tsx",
  "tsc",
  "vite",
  "vitest",
  "eslint",
  "prettier",
  "python3",
  "python",
  "pip",
  "pip3",
  "pytest",
  "cargo",
  "rustc",
  "go",
  "make",
  "cmake",
]);

const MUTATING_SYSTEM_BINARIES = new Set([
  "mkdir",
  "cp",
  "mv",
  "touch",
  "ln",
  "chmod",
  "tar",
  "zip",
  "unzip",
  "rm",
  "kill",
  "pkill",
  "curl",
  "wget",
]);

const SENSITIVE_ARG_RE =
  /(?:^|\/)(?:\.env(?:\.|$)|secrets\.env$|id_rsa|id_ed25519|id_ecdsa|id_dsa|\.ssh(?:\/|$)|authorized_keys$|known_hosts$|shadow$|gshadow$|sudoers$|users\.json$|audit\.jsonl$|agent-pairing\.json$|\.credentials\.json$|login data$|cookies$|key4\.db$|logins\.json$)|\.(?:pem|key|p12|pfx|kdbx)$/i;

const PROTECTED_WRITE_PATH_RE =
  /(?:^|\/)(?:src\/ultron(?:\/|$)|scripts\/start-ultron-linux\.sh$|openultron-ydotoold\.service$|\.env(?:\.|$)|secrets\.env$)/i;

const SYSTEM_ROOT_PREFIXES = [
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/boot",
  "/dev",
  "/proc",
  "/sys",
  "/lib",
  "/lib64",
  "/var",
  "/root",
];

const SAFE_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "XDG_RUNTIME_DIR",
  "XDG_SESSION_TYPE",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "NODE_ENV",
  "NO_COLOR",
  "CI",
]);

const SECRET_ENV_NAME_RE = /(?:API_?KEY|TOKEN|SECRET|PASSW(?:OR)?D|CREDENTIAL|COOKIE|PRIVATE_?KEY|AUTH)/i;

const PROTECTED_SERVICE_NAMES = new Set([
  "apparmor",
  "ufw",
  "firewalld",
  "fail2ban",
  "ssh",
  "sshd",
  "openultron-ydotoold",
  "openultron-ydotoold.service",
  "ydotoold",
]);

const PROTECTED_KILL_TARGETS = new Set([
  "systemd",
  "init",
  "gnome-shell",
  "dbus-daemon",
  "sshd",
  "ydotoold",
  "ultron_linux_agent",
]);

function isUnderRoot(target: string, root: string): boolean {
  const normRoot = path.resolve(root);
  const normTarget = path.resolve(target);
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}${path.sep}`);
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

export function buildSanitizedChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {
    ULTRON_DISABLE_PERSISTED_PAIRING: "1",
    ULTRON_EPHEMERAL_TOKEN: "1",
    ULTRON_EPHEMERAL_MEMORY: "1",
    ULTRON_EPHEMERAL_AUTH: "1",
    ULTRON_EPHEMERAL_AUDIT: "1",
    ULTRON_EPHEMERAL_PERMISSIONS: "1",
  };
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (SECRET_ENV_NAME_RE.test(k)) continue;
    if (SAFE_ENV_KEYS.has(k)) {
      clean[k] = v;
    }
  }
  if (!clean.PATH) {
    clean.PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  }
  return clean;
}

export function resolveAllowedCwd(
  requestedCwd: string | undefined,
  allowedRoots: string[],
): { ok: boolean; cwd?: string; error?: string } {
  const roots = allowedRoots.map((r) => path.resolve(r));
  if (roots.length === 0) {
    return { ok: false, error: "No allowed working directories are configured." };
  }
  const raw = (requestedCwd ?? roots[0]).trim();
  if (!raw || raw.includes("\0")) {
    return { ok: false, error: "Working directory must be a non-empty valid path." };
  }
  const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(roots[0], raw);
  if (!fs.existsSync(candidate)) {
    return { ok: false, error: `Working directory does not exist: ${raw}` };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(candidate);
  } catch {
    return { ok: false, error: "Unable to inspect working directory." };
  }
  if (!stat.isDirectory()) {
    return { ok: false, error: "Working directory path is not a directory." };
  }
  const realCandidate = realpathSafe(candidate);
  const realRoots = roots.map((r) => realpathSafe(r));
  const inside = realRoots.some((root) => isUnderRoot(realCandidate, root));
  if (!inside) {
    return { ok: false, error: "Working directory escapes allowed workspace/home roots." };
  }
  return { ok: true, cwd: realCandidate };
}

function validateArgsArray(args: unknown): { ok: boolean; args?: string[]; error?: string } {
  if (args === undefined || args === null) return { ok: true, args: [] };
  if (!Array.isArray(args)) return { ok: false, error: "args must be an array of strings." };
  if (args.length > MAX_ARGS_COUNT) {
    return { ok: false, error: `Too many arguments (max ${MAX_ARGS_COUNT}).` };
  }
  const out: string[] = [];
  for (const item of args) {
    if (typeof item !== "string") {
      return { ok: false, error: "Every argument in args must be a string." };
    }
    if (item.includes("\0") || item.length > MAX_ARG_LENGTH) {
      return { ok: false, error: `Argument contains null bytes or exceeds ${MAX_ARG_LENGTH} chars.` };
    }
    out.push(item);
  }
  return { ok: true, args: out };
}

function targetsSensitivePath(args: string[], cwd?: string): string | null {
  for (const arg of args) {
    const normalized = arg.replace(/\\/g, "/");
    if (SENSITIVE_ARG_RE.test(normalized)) {
      return arg;
    }
    if (cwd && !arg.startsWith("-") && arg.length > 0 && arg.length < 512) {
      try {
        const candidate = path.isAbsolute(arg) ? path.resolve(arg) : path.resolve(cwd, arg);
        if (fs.existsSync(candidate)) {
          const real = realpathSafe(candidate).replace(/\\/g, "/");
          if (SENSITIVE_ARG_RE.test(real)) {
            return arg;
          }
        }
      } catch {
        // Non-path argument
      }
    }
  }
  return null;
}

function targetsProtectedWritePath(args: string[]): string | null {
  for (const arg of args) {
    const normalized = arg.replace(/\\/g, "/");
    if (PROTECTED_WRITE_PATH_RE.test(normalized)) {
      return arg;
    }
  }
  return null;
}

function isDangerousSystemTarget(arg: string): boolean {
  const trimmed = arg.trim();
  if (!trimmed) return false;
  if (trimmed === "/" || trimmed === "/*" || trimmed === "~" || trimmed === "~/" || trimmed === "$HOME" || trimmed === "*") {
    return true;
  }
  if (trimmed === ".." || trimmed === "../" || trimmed.startsWith("../")) {
    return true;
  }
  const home = path.resolve(os.homedir());
  if (path.isAbsolute(trimmed)) {
    const resolved = path.resolve(trimmed);
    if (resolved === "/" || resolved === home) return true;
    for (const prefix of SYSTEM_ROOT_PREFIXES) {
      if (resolved === prefix || resolved.startsWith(`${prefix}/`)) {
        return true;
      }
    }
  }
  return false;
}

export function classifyTerminalCommand(params: {
  command: string;
  args: string[];
  cwd?: string;
  allowedRoots: string[];
}): TerminalClassification {
  const rawCmd = String(params.command || "").trim();
  const base = path.basename(rawCmd).toLowerCase();
  const args = params.args;
  const lowerArgs = args.map((a) => a.toLowerCase());

  // Command name safety checks
  if (
    !rawCmd ||
    rawCmd.includes("\0") ||
    /[\r\n;&|`$<>]/.test(rawCmd) ||
    /\s/.test(rawCmd)
  ) {
    return {
      level: 3,
      scope: "system.root_shell",
      reason: "Command must be a single executable name/path without whitespace or shell metacharacters.",
      commandBase: base || "invalid",
    };
  }

  // If explicit path is provided, restrict to standard bin dirs or inside allowed roots
  if (rawCmd.includes("/") || rawCmd.includes("\\")) {
    const resolvedCmd = path.resolve(rawCmd);
    const stdBin = ["/usr/bin/", "/bin/", "/usr/local/bin/"].some((p) => resolvedCmd.startsWith(p));
    const insideAllowed = params.allowedRoots.some((r) => isUnderRoot(resolvedCmd, r));
    if (!stdBin && !insideAllowed) {
      return {
        level: 3,
        scope: "system.root_shell",
        reason: `Explicit executable path "${rawCmd}" is outside approved binary and workspace directories.`,
        commandBase: base,
      };
    }
  }

  // Working directory confinement check
  const cwdCheck = resolveAllowedCwd(params.cwd, params.allowedRoots);
  if (!cwdCheck.ok || !cwdCheck.cwd) {
    return {
      level: 3,
      scope: "system.protected_file_write",
      reason: cwdCheck.error || "Invalid working directory.",
      commandBase: base,
    };
  }
  const normalizedCwd = cwdCheck.cwd;

  // LEVEL 3 — Hard-blocked command classes
  if (SHELL_INTERPRETERS.has(base)) {
    return {
      level: 3,
      scope: "system.root_shell",
      reason: `Shell interpreter "${base}" is hard-blocked. Provide an explicit argv command instead.`,
      commandBase: base,
      normalizedCwd,
    };
  }

  if (PRIVILEGE_ESCALATION_BINARIES.has(base)) {
    return {
      level: 3,
      scope: "system.privilege_escalation",
      reason: `Privilege escalation or ownership command "${base}" is hard-blocked.`,
      commandBase: base,
      normalizedCwd,
    };
  }

  if (DISK_DESTROY_BINARIES.has(base) || base.startsWith("mkfs.")) {
    return {
      level: 3,
      scope: "system.disk_destroy",
      reason: `Destructive disk/filesystem command "${base}" is hard-blocked.`,
      commandBase: base,
      normalizedCwd,
    };
  }

  if (SECURITY_CONTROL_BINARIES.has(base)) {
    return {
      level: 3,
      scope: "system.security_disable",
      reason: `Security-control command "${base}" is hard-blocked.`,
      commandBase: base,
      normalizedCwd,
    };
  }

  if (CREDENTIAL_BINARIES.has(base)) {
    return {
      level: 3,
      scope: "system.credential_access",
      reason: `Credential/environment dump command "${base}" is hard-blocked.`,
      commandBase: base,
      normalizedCwd,
    };
  }

  if (KERNEL_POWER_BINARIES.has(base)) {
    return {
      level: 3,
      scope: "system.security_disable",
      reason: `System power/mount/kernel command "${base}" is hard-blocked via terminal executor.`,
      commandBase: base,
      normalizedCwd,
    };
  }

  // Block sensitive credential file reads/copies across any command (including symlink targets)
  const sensitiveArg = targetsSensitivePath(args, normalizedCwd);
  if (sensitiveArg) {
    return {
      level: 3,
      scope: "system.credential_access",
      reason: `Argument "${redactSecrets(sensitiveArg)}" targets a sensitive credential or key file.`,
      commandBase: base,
      normalizedCwd,
    };
  }

  // Special handling for `systemctl`
  if (base === "systemctl") {
    const sub = lowerArgs.find((a) => !a.startsWith("-")) || "";
    const readOnlySubs = new Set(["status", "list-units", "list-unit-files", "is-active", "is-enabled", "show", "list-timers"]);
    if (readOnlySubs.has(sub)) {
      return {
        level: 1,
        scope: "terminal.inspect",
        reason: `Read-only systemctl inspection ("${sub}").`,
        commandBase: base,
        normalizedCwd,
      };
    }
    const disablingSubs = new Set(["disable", "mask", "stop", "kill", "poweroff", "reboot", "halt"]);
    const touchesProtected = lowerArgs.some((a) => PROTECTED_SERVICE_NAMES.has(a));
    if (disablingSubs.has(sub) && touchesProtected) {
      return {
        level: 3,
        scope: "system.security_disable",
        reason: `Disabling or stopping protected security/agent service via systemctl is hard-blocked.`,
        commandBase: base,
        normalizedCwd,
      };
    }
    if (lowerArgs.includes("--user") && ["start", "stop", "restart", "reload"].includes(sub)) {
      return {
        level: 2,
        scope: "terminal.execute_mutating",
        reason: `User-session service mutation ("systemctl --user ${sub}") requires explicit approval.`,
        commandBase: base,
        normalizedCwd,
      };
    }
    return {
      level: 3,
      scope: "system.security_disable",
      reason: `System-wide systemctl mutation ("${sub}") is hard-blocked.`,
      commandBase: base,
      normalizedCwd,
    };
  }

  // Special handling for `git`
  if (base === "git") {
    if (args.some((a) => a === "-c" || a.startsWith("-c") && a.length > 2 && !a.startsWith("-c=") && a !== "--color" || a.startsWith("--config-env"))) {
      return {
        level: 3,
        scope: "system.root_shell",
        reason: "git -c / --config-env overrides are hard-blocked to prevent command smuggling.",
        commandBase: base,
        normalizedCwd,
      };
    }
    const sub = lowerArgs.find((a) => !a.startsWith("-")) || "";
    const hasForce = lowerArgs.some((a) => a === "-f" || a === "--force" || a === "--force-with-lease" || a.startsWith("--force="));
    if (
      (sub === "push" && hasForce) ||
      (sub === "reset" && lowerArgs.includes("--hard")) ||
      (sub === "clean" && lowerArgs.some((a) => a.startsWith("-f") || a === "--force" || /^-[a-z]*f/.test(a))) ||
      (sub === "branch" && args.includes("-D")) ||
      sub === "filter-branch" ||
      sub === "filter-repo" ||
      (sub === "gc" && lowerArgs.some((a) => a.startsWith("--prune")))
    ) {
      return {
        level: 3,
        scope: "git.destructive",
        reason: `Destructive Git operation ("git ${sub}") is hard-blocked.`,
        commandBase: base,
        normalizedCwd,
      };
    }

    const readOnlyGit = new Set(["status", "log", "diff", "show", "rev-parse", "ls-files", "describe", "shortlog", "blame", "config"]);
    if (
      readOnlyGit.has(sub) &&
      !(sub === "config" && !lowerArgs.some((a) => a === "--get" || a === "--list" || a === "-l"))
    ) {
      return {
        level: 1,
        scope: "terminal.dev_read",
        reason: `Read-only Git inspection ("git ${sub}").`,
        commandBase: base,
        normalizedCwd,
      };
    }
    if (sub === "branch" && !lowerArgs.some((a) => a === "-d" || a === "-m" || a === "-c" || a === "--delete" || a === "--move")) {
      return {
        level: 1,
        scope: "terminal.dev_read",
        reason: "Read-only Git branch listing.",
        commandBase: base,
        normalizedCwd,
      };
    }
    if (sub === "remote" && (lowerArgs.includes("-v") || lowerArgs.length === 1)) {
      return {
        level: 1,
        scope: "terminal.dev_read",
        reason: "Read-only Git remote listing.",
        commandBase: base,
        normalizedCwd,
      };
    }
    if (sub === "tag" && !lowerArgs.some((a) => a === "-d" || a === "-a" || a === "-s")) {
      return {
        level: 1,
        scope: "terminal.dev_read",
        reason: "Read-only Git tag listing.",
        commandBase: base,
        normalizedCwd,
      };
    }
    return {
      level: 2,
      scope: "terminal.dev_mutate",
      reason: `Mutating Git command ("git ${sub}") requires confirmation.`,
      commandBase: base,
      normalizedCwd,
    };
  }

  // Special handling for `find` (block dangerous exec/delete flags)
  if (base === "find") {
    const badFindFlags = new Set(["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprintf", "-fls"]);
    if (lowerArgs.some((a) => badFindFlags.has(a))) {
      return {
        level: 3,
        scope: "system.root_shell",
        reason: "find with -exec/-ok/-delete/-fprint flags is hard-blocked.",
        commandBase: base,
        normalizedCwd,
      };
    }
    return {
      level: 1,
      scope: "terminal.inspect",
      reason: "Read-only find inspection.",
      commandBase: base,
      normalizedCwd,
    };
  }

  // Special handling for `rm`
  if (base === "rm") {
    const targets = args.filter((a) => !a.startsWith("-"));
    if (targets.length === 0) {
      return {
        level: 3,
        scope: "system.disk_destroy",
        reason: "rm requires explicit non-system file target(s).",
        commandBase: base,
        normalizedCwd,
      };
    }
    for (const t of targets) {
      if (isDangerousSystemTarget(t) || PROTECTED_WRITE_PATH_RE.test(t.replace(/\\/g, "/"))) {
        return {
          level: 3,
          scope: "system.disk_destroy",
          reason: `Refusing rm targeting root, home, wildcard, system, or protected path ("${t}").`,
          commandBase: base,
          normalizedCwd,
        };
      }
      const resolvedTarget = realpathSafe(path.resolve(normalizedCwd, t));
      const inAllowed = params.allowedRoots.some((r) => isUnderRoot(resolvedTarget, realpathSafe(r)));
      if (!inAllowed || params.allowedRoots.some((r) => resolvedTarget === realpathSafe(r))) {
        return {
          level: 3,
          scope: "system.disk_destroy",
          reason: `rm target "${t}" is outside allowed directories or targets a root directory itself.`,
          commandBase: base,
          normalizedCwd,
        };
      }
    }
    return {
      level: 2,
      scope: "terminal.execute_mutating",
      reason: "Deleting files via rm requires explicit per-action approval.",
      commandBase: base,
      normalizedCwd,
    };
  }

  // Special handling for `chmod` (block setuid/setgid/world-writable + protected paths)
  if (base === "chmod") {
    if (lowerArgs.some((a) => /[+][s]|[0-7]{4}|777|a\+rwx/.test(a))) {
      return {
        level: 3,
        scope: "system.privilege_escalation",
        reason: "chmod with setuid/setgid/777 permissions is hard-blocked.",
        commandBase: base,
        normalizedCwd,
      };
    }
    const protectedHit = targetsProtectedWritePath(args);
    if (protectedHit) {
      return {
        level: 3,
        scope: "system.protected_file_write",
        reason: `chmod on protected file "${protectedHit}" is hard-blocked.`,
        commandBase: base,
        normalizedCwd,
      };
    }
    return {
      level: 2,
      scope: "terminal.execute_mutating",
      reason: "chmod requires explicit per-action approval.",
      commandBase: base,
      normalizedCwd,
    };
  }

  // Special handling for `kill` / `pkill`
  if (base === "kill" || base === "pkill") {
    if (lowerArgs.some((a) => PROTECTED_KILL_TARGETS.has(a) || a === "1" || a === "-1")) {
      return {
        level: 3,
        scope: "system.security_disable",
        reason: `Terminating protected system/agent processes via ${base} is hard-blocked.`,
        commandBase: base,
        normalizedCwd,
      };
    }
    return {
      level: 2,
      scope: "terminal.execute_mutating",
      reason: `Process signaling (${base}) requires explicit per-action approval.`,
      commandBase: base,
      normalizedCwd,
    };
  }

  // Special handling for `cp`, `mv`, `touch`, `mkdir`, `ln` (block protected targets)
  if (["cp", "mv", "touch", "mkdir", "ln"].includes(base)) {
    const protectedHit = targetsProtectedWritePath(args);
    if (protectedHit) {
      return {
        level: 3,
        scope: "system.protected_file_write",
        reason: `Mutating protected path "${protectedHit}" via ${base} is hard-blocked.`,
        commandBase: base,
        normalizedCwd,
      };
    }
    // Check targets don't write directly into protected OS prefixes
    const nonFlags = args.filter((a) => !a.startsWith("-"));
    for (const t of nonFlags) {
      if (isDangerousSystemTarget(t) && (base !== "cp" || nonFlags.length === 1 || t === nonFlags[nonFlags.length - 1])) {
        return {
          level: 3,
          scope: "system.disk_destroy",
          reason: `Targeting system/root path "${t}" via ${base} is hard-blocked.`,
          commandBase: base,
          normalizedCwd,
        };
      }
    }
    return {
      level: 2,
      scope: "terminal.execute_mutating",
      reason: `Filesystem mutation ("${base}") requires explicit per-action approval.`,
      commandBase: base,
      normalizedCwd,
    };
  }

  // Package/listing read-only shortcuts
  if (base === "dpkg" && lowerArgs.some((a) => a === "-l" || a === "-s" || a === "--list" || a === "--status")) {
    return {
      level: 1,
      scope: "terminal.inspect",
      reason: "Read-only package inspection via dpkg.",
      commandBase: base,
      normalizedCwd,
    };
  }
  if (base === "apt" && lowerArgs[0] === "list") {
    return {
      level: 1,
      scope: "terminal.inspect",
      reason: "Read-only package listing via apt list.",
      commandBase: base,
      normalizedCwd,
    };
  }
  if ((base === "snap" || base === "flatpak") && lowerArgs[0] === "list") {
    return {
      level: 1,
      scope: "terminal.inspect",
      reason: `Read-only package listing via ${base} list.`,
      commandBase: base,
      normalizedCwd,
    };
  }

  // Autonomous read-only inspection commands
  if (AUTONOMOUS_INSPECT_BINARIES.has(base)) {
    // Prevent reading system credential locations even via generic cat/grep
    for (const a of args) {
      if (a.startsWith("/etc/shadow") || a.startsWith("/etc/gshadow") || a.startsWith("/etc/sudoers") || a.startsWith("/root/")) {
        return {
          level: 3,
          scope: "system.credential_access",
          reason: `Reading privileged path "${a}" is hard-blocked.`,
          commandBase: base,
          normalizedCwd,
        };
      }
    }
    return {
      level: 1,
      scope: "terminal.inspect",
      reason: `Safe read-only inspection command ("${base}").`,
      commandBase: base,
      normalizedCwd,
    };
  }

  // Developer tools: distinguish read-only versions/status vs mutating actions
  if (MUTATING_DEV_BINARIES.has(base)) {
    const versionOnly =
      args.length === 1 && (args[0] === "--version" || args[0] === "-v" || args[0] === "-V" || args[0] === "version");
    const npmReadOnly =
      (base === "npm" || base === "pnpm" || base === "yarn") &&
      ["list", "ls", "outdated", "view", "audit"].includes(lowerArgs[0] || "") &&
      !lowerArgs.includes("fix");
    const pipReadOnly =
      (base === "pip" || base === "pip3") && ["list", "show", "freeze", "check"].includes(lowerArgs[0] || "");
    const tscNoEmit = base === "tsc" && lowerArgs.includes("--noemit");

    if (versionOnly || npmReadOnly || pipReadOnly || tscNoEmit) {
      return {
        level: 1,
        scope: "terminal.dev_read",
        reason: `Read-only developer inspection ("${base} ${args[0] || ""}").`,
        commandBase: base,
        normalizedCwd,
      };
    }

    // Block dangerous inline eval patterns targeting credentials/security/filesystem destruction
    const joined = args.join(" ");
    if (
      /\b(os\.system|subprocess\.|shutil\.rmtree|child_process|process\.env|fs\.rmSync|rm\s+-rf|\/etc\/shadow|secrets\.env|id_rsa)\b/i.test(
        joined,
      ) &&
      (lowerArgs.includes("-c") || lowerArgs.includes("-e") || lowerArgs.includes("--eval"))
    ) {
      return {
        level: 3,
        scope: "system.root_shell",
        reason: `Inline ${base} script attempting privileged/destructive/secret operation is hard-blocked.`,
        commandBase: base,
        normalizedCwd,
      };
    }

    return {
      level: 2,
      scope: "terminal.dev_mutate",
      reason: `Developer command ("${base}") requires confirmation or active terminal.dev_mutate grant.`,
      commandBase: base,
      normalizedCwd,
    };
  }

  // Remaining allowed mutating commands (curl, wget, tar, zip, unzip)
  if (MUTATING_SYSTEM_BINARIES.has(base)) {
    const protectedHit = targetsProtectedWritePath(args);
    if (protectedHit) {
      return {
        level: 3,
        scope: "system.protected_file_write",
        reason: `Command "${base}" cannot target protected path "${protectedHit}".`,
        commandBase: base,
        normalizedCwd,
      };
    }
    return {
      level: 2,
      scope: "terminal.execute_mutating",
      reason: `Mutating command ("${base}") requires explicit per-action approval.`,
      commandBase: base,
      normalizedCwd,
    };
  }

  // Unknown executables fail closed to explicit per-action approval (never autonomous)
  return {
    level: 2,
    scope: "terminal.execute_mutating",
    reason: `Unclassified command "${base}" fails closed and requires explicit per-action approval.`,
    commandBase: base,
    normalizedCwd,
  };
}

function computeTerminalActionHash(userId: string, command: string, args: string[], cwd: string): string {
  return crypto
    .createHash("sha256")
    .update(canonicalStringify({ userId, command, args, cwd }))
    .digest("hex");
}

function killProcessGroup(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // Already exited
    }
  }
  const timer = setTimeout(() => {
    try {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited
      }
    }
  }, 500);
  timer.unref?.();
}

export class TerminalExecutor {
  private readonly allowedRoots: string[];
  private readonly permissionManager: PermissionManager;
  private readonly auditLogger?: AuditLogger;
  private readonly activeJobs = new Map<string, { child: ChildProcess; summary: TerminalJobSummary; cancelled: boolean }>();
  private readonly history: TerminalJobSummary[] = [];
  private readonly approvals = new Map<string, TerminalApprovalRecord>();
  private readonly maxHistory = 100;

  constructor(options: {
    allowedRoots: string[];
    permissionManager: PermissionManager;
    auditLogger?: AuditLogger;
  }) {
    this.allowedRoots = options.allowedRoots.map((r) => path.resolve(r));
    this.permissionManager = options.permissionManager;
    this.auditLogger = options.auditLogger;
  }

  private pushHistory(summary: TerminalJobSummary): void {
    this.history.unshift({ ...summary, args: [...summary.args] });
    if (this.history.length > this.maxHistory) {
      this.history.length = this.maxHistory;
    }
  }

  private createApproval(params: {
    userId: string;
    command: string;
    args: string[];
    cwd: string;
    classification: TerminalClassification;
  }): TerminalApprovalRecord {
    const now = Date.now();
    const record: TerminalApprovalRecord = {
      id: `tarp_${crypto.randomBytes(6).toString("hex")}`,
      userId: params.userId,
      command: params.command,
      args: [...params.args],
      cwd: params.cwd,
      scope: params.classification.scope,
      level: params.classification.level,
      reason: params.classification.reason,
      actionHash: computeTerminalActionHash(params.userId, params.command, params.args, params.cwd),
      createdAt: now,
      expiresAt: now + APPROVAL_TTL_MS,
      status: "pending",
    };
    this.approvals.set(record.id, record);
    return { ...record };
  }

  decideApproval(params: {
    approvalId: string;
    userId: string;
    isAdmin?: boolean;
    decision: "approve" | "reject";
  }): { ok: boolean; status: number; approval?: TerminalApprovalRecord; error?: string } {
    const rec = this.approvals.get(params.approvalId);
    if (!rec) return { ok: false, status: 404, error: "Terminal approval request not found." };
    if (rec.userId !== params.userId && !params.isAdmin) {
      return { ok: false, status: 403, error: "Cannot decide another user's approval request." };
    }
    if (Date.now() > rec.expiresAt) {
      rec.status = "expired";
      return { ok: false, status: 409, error: "Approval request expired.", approval: { ...rec } };
    }
    if (rec.status !== "pending") {
      return { ok: false, status: 409, error: `Approval is already ${rec.status}.`, approval: { ...rec } };
    }
    rec.status = params.decision === "approve" ? "approved" : "rejected";
    this.auditLogger?.record({
      userId: rec.userId,
      action: `terminal_approval_${rec.status}`,
      category: "developer",
      status: rec.status === "approved" ? "ok" : "blocked",
      detail: `${rec.id} ${rec.command} ${redactSecrets(rec.args.join(" ")).slice(0, 120)}`,
    });
    return { ok: true, status: 200, approval: { ...rec } };
  }

  async execute(request: TerminalExecutionRequest): Promise<TerminalExecutionResult> {
    const startedAt = Date.now();
    const userId = request.userId || "local-default";
    const command = String(request.command || "").trim();

    const argsCheck = validateArgsArray(request.args);
    if (!argsCheck.ok || !argsCheck.args) {
      return {
        ok: false,
        status: 400,
        outcome: "invalid",
        command,
        args: [],
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: Date.now() - startedAt,
        error: argsCheck.error,
      };
    }
    const args = argsCheck.args;

    const classification = classifyTerminalCommand({
      command,
      args,
      cwd: request.cwd,
      allowedRoots: this.allowedRoots,
    });

    // Level 3 hard-block cannot be overridden by any approvalId or runtime grant
    if (classification.level === 3) {
      this.permissionManager.checkPermission({
        userId,
        scope: classification.scope,
        action: `terminal:${command}`,
        detail: `${command} ${args.join(" ")} — ${classification.reason}`,
      });
      return {
        ok: false,
        status: 403,
        outcome: "blocked",
        command,
        args,
        cwd: classification.normalizedCwd,
        classification,
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: Date.now() - startedAt,
        error: classification.reason,
      };
    }

    const cwd = classification.normalizedCwd || this.allowedRoots[0];

    // Check if caller supplied a valid parameter-bound approvalId
    let explicitApprovalGranted = false;
    if (request.approvalId) {
      const rec = this.approvals.get(request.approvalId);
      if (!rec) {
        return {
          ok: false,
          status: 404,
          outcome: "approval_required",
          command,
          args,
          cwd,
          classification,
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: "",
          truncated: false,
          durationMs: Date.now() - startedAt,
          error: "Provided approvalId was not found.",
        };
      }
      if (rec.userId !== userId) {
        return {
          ok: false,
          status: 403,
          outcome: "blocked",
          command,
          args,
          cwd,
          classification,
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: "",
          truncated: false,
          durationMs: Date.now() - startedAt,
          error: "Approval token belongs to a different user session.",
        };
      }
      if (Date.now() > rec.expiresAt) {
        rec.status = "expired";
        return {
          ok: false,
          status: 409,
          outcome: "approval_required",
          command,
          args,
          cwd,
          classification,
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: "",
          truncated: false,
          durationMs: Date.now() - startedAt,
          error: "Approval token has expired.",
        };
      }
      const expectedHash = computeTerminalActionHash(userId, command, args, cwd);
      if (rec.actionHash !== expectedHash || rec.status !== "approved") {
        return {
          ok: false,
          status: 409,
          outcome: "approval_required",
          command,
          args,
          cwd,
          classification,
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: "",
          truncated: false,
          durationMs: Date.now() - startedAt,
          error: rec.status !== "approved"
            ? `Approval token is "${rec.status}" and cannot be used.`
            : "Approval parameters do not match the requested command/args/cwd.",
        };
      }
      rec.status = "consumed";
      explicitApprovalGranted = true;
    }

    const perm = this.permissionManager.checkPermission({
      userId,
      scope: classification.scope,
      action: `terminal:${command}`,
      detail: `${command} ${args.join(" ")}`.slice(0, 200),
      explicitApprovalGranted,
    });

    if (!perm.allowed) {
      if (perm.decision === "deny") {
        return {
          ok: false,
          status: 403,
          outcome: "blocked",
          command,
          args,
          cwd,
          classification,
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: "",
          truncated: false,
          durationMs: Date.now() - startedAt,
          error: perm.reason,
        };
      }
      const approval = this.createApproval({ userId, command, args, cwd, classification });
      return {
        ok: false,
        status: 409,
        outcome: "approval_required",
        command,
        args,
        cwd,
        classification,
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: Date.now() - startedAt,
        approval,
        error: perm.reason,
      };
    }

    // Per-user concurrency bound
    const userRunning = Array.from(this.activeJobs.values()).filter((j) => j.summary.userId === userId).length;
    if (userRunning >= MAX_CONCURRENT_JOBS_PER_USER) {
      return {
        ok: false,
        status: 429,
        outcome: "failed",
        command,
        args,
        cwd,
        classification,
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: Date.now() - startedAt,
        error: `Concurrency limit reached (${MAX_CONCURRENT_JOBS_PER_USER} active terminal jobs).`,
      };
    }

    const timeoutMs = Math.max(
      MIN_TIMEOUT_MS,
      Math.min(MAX_TIMEOUT_MS, Number.isFinite(request.timeoutMs) ? Number(request.timeoutMs) : DEFAULT_TIMEOUT_MS),
    );
    const jobId = `job_${crypto.randomBytes(6).toString("hex")}`;
    const summary: TerminalJobSummary = {
      jobId,
      userId,
      command,
      args: [...args],
      cwd,
      level: classification.level,
      scope: classification.scope,
      status: "running",
      startedAt,
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: "",
      truncated: false,
    };

    return await new Promise<TerminalExecutionResult>((resolve) => {
      let stdoutBuf = Buffer.alloc(0);
      let stderrBuf = Buffer.alloc(0);
      let truncated = false;
      let timedOut = false;
      let settled = false;

      let child: ChildProcess;
      try {
        child = spawn(command, args, {
          cwd,
          shell: false,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: buildSanitizedChildEnv(),
        });
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : "Failed to spawn process.");
        summary.status = "failed";
        summary.endedAt = Date.now();
        summary.durationMs = summary.endedAt - startedAt;
        summary.error = msg;
        this.pushHistory(summary);
        return resolve({
          ok: false,
          status: 500,
          outcome: "failed",
          jobId,
          command,
          args,
          cwd,
          classification,
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: "",
          truncated: false,
          durationMs: summary.durationMs,
          error: msg,
        });
      }

      const active = { child, summary, cancelled: false };
      this.activeJobs.set(jobId, active);

      const onAbort = () => {
        active.cancelled = true;
        killProcessGroup(child);
      };
      if (request.signal) {
        if (request.signal.aborted) {
          onAbort();
        } else {
          request.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child);
      }, timeoutMs);
      timer.unref?.();

      const finish = (code: number | null, sig: NodeJS.Signals | null, spawnErr?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (request.signal) request.signal.removeEventListener("abort", onAbort);
        this.activeJobs.delete(jobId);

        const endedAt = Date.now();
        const durationMs = endedAt - startedAt;
        const cleanStdout = redactSecrets(stdoutBuf.toString("utf8"));
        const cleanStderr = redactSecrets(stderrBuf.toString("utf8"));
        const outcome: TerminalExecutionResult["outcome"] = active.cancelled
          ? "cancelled"
          : timedOut
            ? "timed_out"
            : spawnErr
              ? "failed"
              : code === 0
                ? "completed"
                : "failed";
        const errorText = spawnErr
          ? redactSecrets(spawnErr.message)
          : timedOut
            ? `Command timed out after ${timeoutMs}ms.`
            : active.cancelled
              ? "Command was cancelled."
              : undefined;

        summary.status = outcome;
        summary.endedAt = endedAt;
        summary.durationMs = durationMs;
        summary.exitCode = code;
        summary.signal = sig;
        summary.stdout = cleanStdout;
        summary.stderr = cleanStderr;
        summary.truncated = truncated;
        summary.error = errorText;
        this.pushHistory(summary);

        this.auditLogger?.record({
          userId,
          action: "terminal_execute",
          category: "developer",
          status: outcome === "completed" ? "ok" : "error",
          detail: `[${outcome} L${classification.level} ${jobId}] ${command} ${redactSecrets(args.join(" ")).slice(0, 120)} exit=${code} (${durationMs}ms)`,
        });

        resolve({
          ok: outcome === "completed",
          status: outcome === "timed_out" ? 408 : outcome === "cancelled" ? 499 : spawnErr ? 422 : 200,
          outcome,
          jobId,
          command,
          args,
          cwd,
          classification,
          exitCode: code,
          signal: sig,
          stdout: cleanStdout,
          stderr: cleanStderr,
          truncated,
          durationMs,
          error: errorText,
        });
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutBuf.length >= MAX_STDOUT_BYTES) {
          truncated = true;
          return;
        }
        const remaining = MAX_STDOUT_BYTES - stdoutBuf.length;
        if (chunk.length > remaining) {
          stdoutBuf = Buffer.concat([stdoutBuf, chunk.subarray(0, remaining)]);
          truncated = true;
        } else {
          stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBuf.length >= MAX_STDERR_BYTES) {
          truncated = true;
          return;
        }
        const remaining = MAX_STDERR_BYTES - stderrBuf.length;
        if (chunk.length > remaining) {
          stderrBuf = Buffer.concat([stderrBuf, chunk.subarray(0, remaining)]);
          truncated = true;
        } else {
          stderrBuf = Buffer.concat([stderrBuf, chunk]);
        }
      });

      child.on("error", (err) => finish(null, null, err));
      child.on("close", (code, sig) => finish(code, sig));
    });
  }

  cancel(jobId: string, userId: string, isAdmin = false): { ok: boolean; status: number; cancelled: boolean; error?: string } {
    const active = this.activeJobs.get(jobId);
    if (!active) {
      return { ok: false, status: 404, cancelled: false, error: "Active terminal job not found." };
    }
    if (active.summary.userId !== userId && !isAdmin) {
      return { ok: false, status: 403, cancelled: false, error: "Cannot cancel another user's job." };
    }
    active.cancelled = true;
    killProcessGroup(active.child);
    return { ok: true, status: 200, cancelled: true };
  }

  cancelAllForUser(userId?: string): number {
    let count = 0;
    for (const active of this.activeJobs.values()) {
      if (!userId || active.summary.userId === userId) {
        active.cancelled = true;
        killProcessGroup(active.child);
        count += 1;
      }
    }
    return count;
  }

  listJobs(options: { userId: string; isAdmin?: boolean; includeAll?: boolean; limit?: number }) {
    const limit = Math.max(1, Math.min(100, options.limit ?? 30));
    const canSeeAll = Boolean(options.isAdmin && options.includeAll);
    const active = Array.from(this.activeJobs.values())
      .map((a) => ({ ...a.summary, args: [...a.summary.args] }))
      .filter((j) => canSeeAll || j.userId === options.userId);
    const recent = this.history
      .filter((j) => canSeeAll || j.userId === options.userId)
      .slice(0, limit)
      .map((j) => ({ ...j, args: [...j.args] }));
    const pendingApprovals = Array.from(this.approvals.values())
      .filter((a) => a.status === "pending" && Date.now() <= a.expiresAt && (canSeeAll || a.userId === options.userId))
      .map((a) => ({ ...a, args: [...a.args] }));
    return { active, recent, pendingApprovals };
  }
}
