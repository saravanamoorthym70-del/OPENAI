import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ALLOWLISTED_TOOLS, redactSecrets, type RiskLevel } from "./safety.ts";
import type { AuditLogger } from "./security.ts";

/**
 * Centralized Three-Level Permission Model for ULTRON Autonomous Linux Control:
 *
 * - LEVEL 1 (autonomous): Safe, reversible operations execute without repeated confirmation.
 * - LEVEL 2 (confirmation): Mutating or sensitive operations require explicit user approval
 *   (some non-destructive Level 2 scopes may be temporarily granted at runtime with a TTL).
 * - LEVEL 3 (restricted): Dangerous operations are hard-blocked and CANNOT be authorized
 *   through ordinary runtime permission toggles.
 */
export type PermissionLevel = 1 | 2 | 3;

export type PermissionLevelKey =
  | "level_1_autonomous"
  | "level_2_confirmation"
  | "level_3_restricted";

export type PermissionDecision = "allow" | "require_approval" | "deny";

export interface PermissionScopeDefinition {
  scope: string;
  label: string;
  description: string;
  level: PermissionLevel;
  levelKey: PermissionLevelKey;
  category:
    | "inspection"
    | "filesystem"
    | "terminal"
    | "desktop"
    | "system"
    | "comms"
    | "developer"
    | "restricted";
  /** Whether a user can grant a temporary runtime toggle for this scope. Always false for Level 3. */
  grantable: boolean;
  /** Default TTL for temporary runtime grants (ms). */
  defaultTtlMs: number;
  /** Maximum TTL allowed for temporary runtime grants (ms). */
  maxTtlMs: number;
  /** Whether only admin sessions may grant this scope at runtime. */
  adminOnlyGrant: boolean;
}

export interface PermissionGrantRecord {
  id: string;
  userId: string;
  scope: string;
  level: PermissionLevel;
  grantedBy: string;
  reason: string;
  grantedAt: number;
  expiresAt: number;
  revokedAt?: number;
  revokedBy?: string;
}

export interface PermissionAuditEntry {
  id: string;
  ts: number;
  userId: string;
  actor: string;
  action:
    | "check_allow"
    | "check_require_approval"
    | "check_deny"
    | "grant"
    | "grant_blocked"
    | "revoke"
    | "revoke_all";
  scope: string;
  level: PermissionLevel;
  decision: PermissionDecision;
  detail: string;
}

export interface PermissionCheckResult {
  allowed: boolean;
  decision: PermissionDecision;
  scope: string;
  level: PermissionLevel;
  levelKey: PermissionLevelKey;
  reason: string;
  grantId?: string;
}

export interface CapabilityRegistryEntry {
  id: string;
  kind: "tool" | "system_tool" | "terminal_tier" | "restricted_rule";
  name: string;
  label: string;
  description: string;
  category: string;
  scope: string;
  level: PermissionLevel;
  levelKey: PermissionLevelKey;
  riskLevel: RiskLevel;
  reversible: boolean;
  requiresLocalAgent: boolean;
  grantable: boolean;
  timeoutMs?: number;
  activeGrant?: boolean;
  available?: boolean;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export function levelToKey(level: PermissionLevel): PermissionLevelKey {
  if (level === 1) return "level_1_autonomous";
  if (level === 2) return "level_2_confirmation";
  return "level_3_restricted";
}

export const PERMISSION_LEVELS_METADATA: ReadonlyArray<{
  level: PermissionLevel;
  key: PermissionLevelKey;
  name: string;
  summary: string;
  runtimeGrantable: boolean;
}> = Object.freeze([
  {
    level: 1,
    key: "level_1_autonomous",
    name: "LEVEL 1 — AUTONOMOUS",
    summary: "Safe, reversible inspection and read-only operations execute without repeated confirmation.",
    runtimeGrantable: false,
  },
  {
    level: 2,
    key: "level_2_confirmation",
    name: "LEVEL 2 — CONFIRMATION",
    summary: "Mutating or sensitive operations require explicit user approval (selected scopes support time-bounded runtime grants).",
    runtimeGrantable: true,
  },
  {
    level: 3,
    key: "level_3_restricted",
    name: "LEVEL 3 — RESTRICTED",
    summary: "Dangerous operations are hard-blocked and cannot be authorized through runtime permission toggles.",
    runtimeGrantable: false,
  },
]);

function defScope(
  scope: string,
  label: string,
  description: string,
  level: PermissionLevel,
  category: PermissionScopeDefinition["category"],
  opts: Partial<Pick<PermissionScopeDefinition, "grantable" | "defaultTtlMs" | "maxTtlMs" | "adminOnlyGrant">> = {},
): PermissionScopeDefinition {
  const isLevel3 = level === 3;
  return Object.freeze({
    scope,
    label,
    description,
    level,
    levelKey: levelToKey(level),
    category,
    grantable: isLevel3 ? false : Boolean(opts.grantable ?? false),
    defaultTtlMs: isLevel3 ? 0 : (opts.defaultTtlMs ?? HOUR_MS),
    maxTtlMs: isLevel3 ? 0 : (opts.maxTtlMs ?? DAY_MS),
    adminOnlyGrant: isLevel3 ? true : Boolean(opts.adminOnlyGrant ?? false),
  });
}

export const PERMISSION_SCOPES: Readonly<Record<string, PermissionScopeDefinition>> = Object.freeze({
  // --- LEVEL 1 — AUTONOMOUS ---
  "desktop.status": defScope(
    "desktop.status",
    "Desktop Status & Display Info",
    "Read desktop session state, active window, brightness, and available tools.",
    1,
    "inspection",
  ),
  "screen.capture": defScope(
    "screen.capture",
    "Screen Capture & OCR",
    "Capture ephemeral resized screenshots and read visible OCR text.",
    1,
    "inspection",
  ),
  "accessibility.inspect": defScope(
    "accessibility.inspect",
    "Accessibility Tree Inspection",
    "Inspect windows and UI elements via AT-SPI accessibility APIs.",
    1,
    "inspection",
  ),
  "system.stats": defScope(
    "system.stats",
    "System Health & Network Stats",
    "Read CPU, RAM, disk, battery, thermal, and network status.",
    1,
    "system",
  ),
  "system.processes": defScope(
    "system.processes",
    "List Running Processes",
    "Inspect running processes with secret-redacted command summaries.",
    1,
    "system",
  ),
  "system.services": defScope(
    "system.services",
    "List System & User Services",
    "Read systemd service status and unit states (read-only).",
    1,
    "system",
  ),
  "system.apps": defScope(
    "system.apps",
    "List Installed Applications",
    "Discover installed desktop apps (.desktop entries) and common packages.",
    1,
    "system",
  ),
  "fs.list": defScope(
    "fs.list",
    "List Directory Contents",
    "List entries inside confined workspace or home directories.",
    1,
    "filesystem",
  ),
  "fs.search": defScope(
    "fs.search",
    "Search Files",
    "Search filenames inside confined workspace or home directories.",
    1,
    "filesystem",
  ),
  "fs.read": defScope(
    "fs.read",
    "Read Non-Sensitive Files",
    "Read bounded UTF-8 text files inside confined directories (secrets excluded).",
    1,
    "filesystem",
  ),
  "clipboard.read": defScope(
    "clipboard.read",
    "Read Clipboard",
    "Read current plain-text clipboard contents with secret redaction.",
    1,
    "desktop",
  ),
  "app.launch": defScope(
    "app.launch",
    "Launch Application / URL",
    "Launch allowlisted desktop apps, user documents, or safe https:// URLs.",
    1,
    "desktop",
  ),
  "desktop.navigate": defScope(
    "desktop.navigate",
    "Pointer & Focus Navigation",
    "Move pointer, scroll, focus windows, or cancel active desktop actions.",
    1,
    "desktop",
  ),
  "terminal.inspect": defScope(
    "terminal.inspect",
    "Safe Terminal Inspection",
    "Run read-only argv-based inspection commands (shell=False, confined cwd).",
    1,
    "terminal",
  ),
  "terminal.dev_read": defScope(
    "terminal.dev_read",
    "Read-Only Developer Commands",
    "Run read-only git, runtime version, lint/typecheck, and status commands.",
    1,
    "developer",
  ),

  // --- LEVEL 2 — CONFIRMATION ---
  "input.interact": defScope(
    "input.interact",
    "Interactive UI Input",
    "Click, drag, type text, and send keyboard shortcuts on the desktop.",
    2,
    "desktop",
    { grantable: true, defaultTtlMs: 30 * 60 * 1000, maxTtlMs: 4 * HOUR_MS },
  ),
  "clipboard.write": defScope(
    "clipboard.write",
    "Write Clipboard",
    "Replace the system clipboard contents.",
    2,
    "desktop",
    { grantable: true, defaultTtlMs: 30 * 60 * 1000, maxTtlMs: 4 * HOUR_MS },
  ),
  "media.control": defScope(
    "media.control",
    "Media & Audio Control",
    "Play/pause media, change volume, mute audio, or adjust brightness.",
    2,
    "desktop",
    { grantable: true, defaultTtlMs: 2 * HOUR_MS, maxTtlMs: DAY_MS },
  ),
  "fs.create": defScope(
    "fs.create",
    "Create Files",
    "Create new files inside confined workspace or home directories.",
    2,
    "filesystem",
    { grantable: true, defaultTtlMs: HOUR_MS, maxTtlMs: 8 * HOUR_MS },
  ),
  "fs.copy": defScope(
    "fs.copy",
    "Copy Files",
    "Copy files inside confined workspace or home directories.",
    2,
    "filesystem",
    { grantable: true, defaultTtlMs: HOUR_MS, maxTtlMs: 8 * HOUR_MS },
  ),
  "fs.mkdir": defScope(
    "fs.mkdir",
    "Create Directories",
    "Create directories inside confined workspace or home directories.",
    2,
    "filesystem",
    { grantable: true, defaultTtlMs: HOUR_MS, maxTtlMs: 8 * HOUR_MS },
  ),
  "fs.move": defScope(
    "fs.move",
    "Move Files",
    "Move files or directories inside confined directories.",
    2,
    "filesystem",
    { grantable: true, defaultTtlMs: 30 * 60 * 1000, maxTtlMs: 4 * HOUR_MS },
  ),
  "fs.rename": defScope(
    "fs.rename",
    "Rename Files",
    "Rename files inside their parent directory.",
    2,
    "filesystem",
    { grantable: true, defaultTtlMs: 30 * 60 * 1000, maxTtlMs: 4 * HOUR_MS },
  ),
  "fs.overwrite": defScope(
    "fs.overwrite",
    "Overwrite Existing Files",
    "Overwrite an existing file (always requires explicit confirmation).",
    2,
    "filesystem",
    { grantable: false },
  ),
  "fs.delete": defScope(
    "fs.delete",
    "Move Files to Trash",
    "Recoverable file deletion via Trash (always requires explicit confirmation).",
    2,
    "filesystem",
    { grantable: false },
  ),
  "terminal.dev_mutate": defScope(
    "terminal.dev_mutate",
    "Mutating Developer Commands",
    "Run dev build/test/format/install commands via argv-based execution (shell=False).",
    2,
    "developer",
    { grantable: true, defaultTtlMs: HOUR_MS, maxTtlMs: 4 * HOUR_MS },
  ),
  "terminal.execute_mutating": defScope(
    "terminal.execute_mutating",
    "Mutating System/File Commands",
    "Run approved mutating terminal commands (always requires explicit approval).",
    2,
    "terminal",
    { grantable: false, adminOnlyGrant: true },
  ),
  "dev.patch": defScope(
    "dev.patch",
    "Workspace Code Patching",
    "Apply SHA-256 guarded workspace edits with automatic backup.",
    2,
    "developer",
    { grantable: false },
  ),
  "system.close_app": defScope(
    "system.close_app",
    "Close Running Applications",
    "Gracefully close non-protected desktop applications.",
    2,
    "system",
    { grantable: false },
  ),
  "system.radio": defScope(
    "system.radio",
    "Toggle Network Radios",
    "Enable or disable Wi-Fi or Bluetooth radios.",
    2,
    "system",
    { grantable: false },
  ),
  "system.power": defScope(
    "system.power",
    "System Power & Lock",
    "Lock, suspend, reboot, or shut down the host system.",
    2,
    "system",
    { grantable: false, adminOnlyGrant: true },
  ),
  "comms.send": defScope(
    "comms.send",
    "Send External Messages / Email",
    "Send outbound messages or emails (always requires explicit confirmation).",
    2,
    "comms",
    { grantable: false },
  ),
  "package.install": defScope(
    "package.install",
    "Install Software Packages",
    "Install validated software packages (always requires explicit confirmation).",
    2,
    "system",
    { grantable: false, adminOnlyGrant: true },
  ),
  "privileged.action": defScope(
    "privileged.action",
    "Approved Administrative Action",
    "Explicitly approved non-destructive administrative task.",
    2,
    "system",
    { grantable: false, adminOnlyGrant: true },
  ),

  // --- LEVEL 3 — RESTRICTED (HARD-BLOCKED; NEVER GRANTABLE) ---
  "system.root_shell": defScope(
    "system.root_shell",
    "Unrestricted Root / Shell Execution",
    "Hard-blocked: raw shell interpreters (sh/bash -c) and unrestricted root shells are never permitted.",
    3,
    "restricted",
  ),
  "system.disk_destroy": defScope(
    "system.disk_destroy",
    "Destructive Disk & Filesystem Ops",
    "Hard-blocked: formatting, partitioning, raw dd device writes, wiping, or recursive root/home deletion.",
    3,
    "restricted",
  ),
  "system.credential_access": defScope(
    "system.credential_access",
    "Credential & Secret Extraction",
    "Hard-blocked: reading .env, secrets.env, SSH private keys, /etc/shadow, keyrings, or auth stores.",
    3,
    "restricted",
  ),
  "system.privilege_escalation": defScope(
    "system.privilege_escalation",
    "Unauthorized Privilege Escalation",
    "Hard-blocked: sudo, su, pkexec, doas, setuid changes, chown root, setcap, or container escape tools.",
    3,
    "restricted",
  ),
  "system.security_disable": defScope(
    "system.security_disable",
    "Security Control Disabling",
    "Hard-blocked: disabling firewalls (ufw/iptables/nft), AppArmor, SELinux, fail2ban, or core agent services.",
    3,
    "restricted",
  ),
  "git.destructive": defScope(
    "git.destructive",
    "Destructive Git Operations",
    "Hard-blocked: force push, hard reset, clean -fd, branch -D, or history rewriting.",
    3,
    "restricted",
  ),
  "system.protected_file_write": defScope(
    "system.protected_file_write",
    "Protected File Modification",
    "Hard-blocked: modifying protected ULTRON source/service/config files via automated tools.",
    3,
    "restricted",
  ),
});

export const TOOL_SCOPE_MAP: Readonly<Record<string, string>> = Object.freeze({
  get_desktop_status: "desktop.status",
  get_brightness: "desktop.status",
  capture_screen: "screen.capture",
  read_ocr: "screen.capture",
  inspect_accessibility_tree: "accessibility.inspect",
  inspect_accessibility: "accessibility.inspect",
  find_visible_element: "accessibility.inspect",
  list_windows: "accessibility.inspect",
  get_system_stats: "system.stats",
  get_network_status: "system.stats",
  list_processes: "system.processes",
  list_services: "system.services",
  get_installed_apps: "system.apps",
  list_directory: "fs.list",
  search_files: "fs.search",
  find_recent_documents: "fs.search",
  read_file: "fs.read",
  copy_file: "fs.copy",
  make_directory: "fs.mkdir",
  create_file: "fs.create",
  move_file: "fs.move",
  rename_file: "fs.rename",
  delete_file: "fs.delete",
  read_clipboard: "clipboard.read",
  clipboard_read: "clipboard.read",
  write_clipboard: "clipboard.write",
  clipboard_write: "clipboard.write",
  open_application: "app.launch",
  launch_app: "app.launch",
  open_document: "app.launch",
  open_url: "app.launch",
  move_mouse: "desktop.navigate",
  mouse_move: "desktop.navigate",
  scroll_screen: "desktop.navigate",
  mouse_scroll: "desktop.navigate",
  focus_window: "desktop.navigate",
  cancel_current_action: "desktop.navigate",
  click_element: "input.interact",
  double_click_element: "input.interact",
  right_click_element: "input.interact",
  mouse_click: "input.interact",
  mouse_double_click: "input.interact",
  mouse_right_click: "input.interact",
  drag_and_drop: "input.interact",
  type_text: "input.interact",
  keyboard_type: "input.interact",
  press_key: "input.interact",
  keyboard_shortcut: "input.interact",
  control_media: "media.control",
  media_control: "media.control",
  set_volume: "media.control",
  mute_audio: "media.control",
  set_brightness: "media.control",
  set_brightness_relative: "media.control",
  close_app: "system.close_app",
  toggle_wifi: "system.radio",
  toggle_bluetooth: "system.radio",
  lock_screen: "system.power",
  system_power: "system.power",
  send_message: "comms.send",
  send_email: "comms.send",
  install_package: "package.install",
  privileged_action: "privileged.action",
  run_command: "terminal.execute_mutating",
  run_terminal_command: "terminal.execute_mutating",
});

export const DOMAIN_SCOPE_GROUPS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  filesystem: ["fs.list", "fs.search", "fs.read", "fs.create", "fs.copy", "fs.mkdir", "fs.move", "fs.rename", "fs.overwrite", "fs.delete"],
  terminal: ["terminal.inspect", "terminal.dev_read", "terminal.dev_mutate", "terminal.execute_mutating"],
  browser: ["app.launch"],
  apps: ["app.launch", "system.apps", "system.close_app"],
  desktop: ["desktop.status", "screen.capture", "accessibility.inspect", "clipboard.read", "clipboard.write", "desktop.navigate", "input.interact", "media.control"],
  system: ["system.stats", "system.processes", "system.services", "system.apps", "system.close_app", "system.radio", "system.power", "package.install", "privileged.action"],
});

function atomicWriteOwnerOnly(filePath: string, data: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const fd = fs.openSync(tmpPath, "w", 0o600);
  try {
    fs.writeFileSync(fd, data, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on filesystems that disallow chmod
  }
}

export class PermissionManager {
  // Key: `${userId}\0${scope}` -> active grant
  private readonly grants = new Map<string, PermissionGrantRecord>();
  private readonly auditEntries: PermissionAuditEntry[] = [];
  private readonly maxAuditEntries = 400;
  private readonly persistPath: string | null;
  private readonly auditLogger?: AuditLogger;

  constructor(options?: {
    persistPath?: string | null;
    auditLogger?: AuditLogger;
  }) {
    this.auditLogger = options?.auditLogger;
    if (options?.persistPath === null || process.env.ULTRON_EPHEMERAL_PERMISSIONS === "1") {
      this.persistPath = null;
    } else if (options?.persistPath) {
      this.persistPath = path.resolve(options.persistPath);
    } else if (process.env.ULTRON_PERMISSIONS_PATH?.trim()) {
      this.persistPath = path.resolve(process.env.ULTRON_PERMISSIONS_PATH.trim());
    } else {
      this.persistPath = path.join(os.homedir(), ".config", "ultron", "permissions.json");
    }
    this.loadFromDisk();
  }

  private key(userId: string, scope: string): string {
    return `${userId}\0${scope}`;
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.persistPath, "utf8")) as {
        grants?: PermissionGrantRecord[];
      };
      const now = Date.now();
      for (const g of raw.grants ?? []) {
        if (!g?.userId || !g?.scope) continue;
        const def = PERMISSION_SCOPES[g.scope];
        // Never restore a Level 3 scope grant even if a file was tampered with
        if (!def || def.level === 3 || !def.grantable) continue;
        if (g.revokedAt || now > g.expiresAt) continue;
        this.grants.set(this.key(g.userId, g.scope), g);
      }
    } catch {
      // Ignore corrupt file; fail closed with zero active grants
    }
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    try {
      const now = Date.now();
      const active = Array.from(this.grants.values()).filter(
        (g) => !g.revokedAt && now <= g.expiresAt,
      );
      atomicWriteOwnerOnly(this.persistPath, JSON.stringify({ grants: active }, null, 2));
    } catch {
      // Non-fatal; in-memory state stays authoritative
    }
  }

  private recordAudit(entry: Omit<PermissionAuditEntry, "id" | "ts">): PermissionAuditEntry {
    const clean: PermissionAuditEntry = {
      id: `perm_${crypto.randomBytes(6).toString("hex")}`,
      ts: Date.now(),
      userId: entry.userId || "local-default",
      actor: String(entry.actor || entry.userId || "local-default").slice(0, 64),
      action: entry.action,
      scope: String(entry.scope || "unknown").slice(0, 80),
      level: entry.level,
      decision: entry.decision,
      detail: redactSecrets(String(entry.detail || "")).slice(0, 400),
    };
    this.auditEntries.unshift(clean);
    if (this.auditEntries.length > this.maxAuditEntries) {
      this.auditEntries.length = this.maxAuditEntries;
    }
    this.auditLogger?.record({
      userId: clean.userId,
      action: `perm_${clean.action}`,
      category: "security",
      status:
        clean.decision === "deny"
          ? "blocked"
          : clean.decision === "require_approval"
            ? "pending"
            : "ok",
      detail: `[L${clean.level} ${clean.scope}] ${clean.detail}`,
    });
    return clean;
  }

  private getActiveGrantInternal(userId: string, scope: string, now = Date.now()): PermissionGrantRecord | null {
    const k = this.key(userId, scope);
    const grant = this.grants.get(k);
    if (!grant) return null;
    if (grant.revokedAt || now > grant.expiresAt) {
      this.grants.delete(k);
      return null;
    }
    return grant;
  }

  getScopeDefinition(scope: string): PermissionScopeDefinition | undefined {
    return PERMISSION_SCOPES[scope];
  }

  getScopeForTool(toolName: string): string | undefined {
    return TOOL_SCOPE_MAP[toolName];
  }

  /**
   * Central enforcement check invoked before executing tools, terminal commands, or system actions.
   */
  checkPermission(params: {
    userId: string;
    scope: string;
    action?: string;
    detail?: string;
    actor?: string;
    explicitApprovalGranted?: boolean;
  }): PermissionCheckResult {
    const userId = params.userId || "local-default";
    const def = PERMISSION_SCOPES[params.scope];
    if (!def) {
      const reason = `Unknown permission scope "${params.scope}" fails closed.`;
      this.recordAudit({
        userId,
        actor: params.actor || userId,
        action: "check_deny",
        scope: params.scope,
        level: 3,
        decision: "deny",
        detail: `${params.action ? `${params.action}: ` : ""}${reason}`,
      });
      return {
        allowed: false,
        decision: "deny",
        scope: params.scope,
        level: 3,
        levelKey: "level_3_restricted",
        reason,
      };
    }

    // LEVEL 3 — Hard-blocked regardless of runtime grants or explicitApprovalGranted flag
    if (def.level === 3) {
      const reason = `Hard-blocked (LEVEL 3 RESTRICTED): ${def.description}`;
      this.recordAudit({
        userId,
        actor: params.actor || userId,
        action: "check_deny",
        scope: def.scope,
        level: 3,
        decision: "deny",
        detail: `${params.action ? `${params.action}: ` : ""}${params.detail || reason}`,
      });
      return {
        allowed: false,
        decision: "deny",
        scope: def.scope,
        level: 3,
        levelKey: "level_3_restricted",
        reason,
      };
    }

    // LEVEL 1 — Autonomous
    if (def.level === 1) {
      const reason = `Allowed autonomously (LEVEL 1): ${def.label}.`;
      this.recordAudit({
        userId,
        actor: params.actor || userId,
        action: "check_allow",
        scope: def.scope,
        level: 1,
        decision: "allow",
        detail: params.detail || params.action || reason,
      });
      return {
        allowed: true,
        decision: "allow",
        scope: def.scope,
        level: 1,
        levelKey: "level_1_autonomous",
        reason,
      };
    }

    // LEVEL 2 — Confirmation (either explicit per-action approval or valid TTL grant on grantable scopes)
    if (params.explicitApprovalGranted) {
      const reason = `Allowed via explicit user approval (LEVEL 2): ${def.label}.`;
      this.recordAudit({
        userId,
        actor: params.actor || userId,
        action: "check_allow",
        scope: def.scope,
        level: 2,
        decision: "allow",
        detail: params.detail || params.action || reason,
      });
      return {
        allowed: true,
        decision: "allow",
        scope: def.scope,
        level: 2,
        levelKey: "level_2_confirmation",
        reason,
      };
    }

    if (def.grantable) {
      const activeGrant = this.getActiveGrantInternal(userId, def.scope);
      if (activeGrant) {
        const reason = `Allowed via active runtime grant (${activeGrant.id}) until ${new Date(activeGrant.expiresAt).toISOString()}.`;
        this.recordAudit({
          userId,
          actor: params.actor || userId,
          action: "check_allow",
          scope: def.scope,
          level: 2,
          decision: "allow",
          detail: params.detail || params.action || reason,
        });
        return {
          allowed: true,
          decision: "allow",
          scope: def.scope,
          level: 2,
          levelKey: "level_2_confirmation",
          reason,
          grantId: activeGrant.id,
        };
      }
    }

    const reason = def.grantable
      ? `Explicit approval required (LEVEL 2): "${def.scope}". Approve this action or grant a temporary scope.`
      : `Explicit per-action approval required (LEVEL 2): "${def.scope}" cannot be pre-authorized via runtime toggle.`;
    this.recordAudit({
      userId,
      actor: params.actor || userId,
      action: "check_require_approval",
      scope: def.scope,
      level: 2,
      decision: "require_approval",
      detail: params.detail || params.action || reason,
    });
    return {
      allowed: false,
      decision: "require_approval",
      scope: def.scope,
      level: 2,
      levelKey: "level_2_confirmation",
      reason,
    };
  }

  grantScope(params: {
    userId: string;
    role: "admin" | "user";
    scope: string;
    ttlMs?: number;
    reason?: string;
    grantedBy?: string;
  }): { ok: boolean; status: number; grant?: PermissionGrantRecord; error?: string } {
    const userId = params.userId || "local-default";
    const actor = params.grantedBy || userId;
    const scope = String(params.scope || "").trim();
    const def = PERMISSION_SCOPES[scope];
    if (!def) {
      this.recordAudit({
        userId,
        actor,
        action: "grant_blocked",
        scope: scope || "invalid",
        level: 3,
        decision: "deny",
        detail: `Rejected grant for unknown scope "${scope}".`,
      });
      return { ok: false, status: 400, error: `Unknown permission scope "${scope}".` };
    }

    if (def.level === 3) {
      const error = `Cannot grant LEVEL 3 RESTRICTED scope "${scope}". Restricted operations are permanently hard-blocked.`;
      this.recordAudit({
        userId,
        actor,
        action: "grant_blocked",
        scope,
        level: 3,
        decision: "deny",
        detail: error,
      });
      return { ok: false, status: 403, error };
    }

    if (def.level === 1) {
      return {
        ok: false,
        status: 400,
        error: `Scope "${scope}" is already LEVEL 1 AUTONOMOUS and does not require a runtime grant.`,
      };
    }

    if (!def.grantable) {
      const error = `Scope "${scope}" requires explicit per-action confirmation and cannot be granted via runtime toggle.`;
      this.recordAudit({
        userId,
        actor,
        action: "grant_blocked",
        scope,
        level: 2,
        decision: "deny",
        detail: error,
      });
      return { ok: false, status: 403, error };
    }

    if (def.adminOnlyGrant && params.role !== "admin") {
      const error = `Admin role is required to grant scope "${scope}".`;
      this.recordAudit({
        userId,
        actor,
        action: "grant_blocked",
        scope,
        level: 2,
        decision: "deny",
        detail: error,
      });
      return { ok: false, status: 403, error };
    }

    const rawTtl = params.ttlMs === undefined ? def.defaultTtlMs : Number(params.ttlMs);
    if (!Number.isFinite(rawTtl) || rawTtl < 60_000 || rawTtl > def.maxTtlMs) {
      return {
        ok: false,
        status: 400,
        error: `ttlMs must be a finite number between 60000 (1m) and ${def.maxTtlMs} ms.`,
      };
    }

    const now = Date.now();
    const record: PermissionGrantRecord = {
      id: `grt_${crypto.randomBytes(6).toString("hex")}`,
      userId,
      scope: def.scope,
      level: def.level,
      grantedBy: actor,
      reason: redactSecrets(String(params.reason || "User runtime scope grant")).slice(0, 200),
      grantedAt: now,
      expiresAt: now + Math.round(rawTtl),
    };
    this.grants.set(this.key(userId, def.scope), record);
    this.saveToDisk();

    this.recordAudit({
      userId,
      actor,
      action: "grant",
      scope: def.scope,
      level: def.level,
      decision: "allow",
      detail: `Granted "${def.scope}" (${record.id}) for ${Math.round(rawTtl / 1000)}s: ${record.reason}`,
    });
    return { ok: true, status: 200, grant: { ...record } };
  }

  revokeScope(params: {
    userId: string;
    scope: string;
    revokedBy?: string;
  }): { ok: boolean; revoked: boolean; scope: string; previousGrantId?: string } {
    const userId = params.userId || "local-default";
    const actor = params.revokedBy || userId;
    const scope = String(params.scope || "").trim();
    const k = this.key(userId, scope);
    const existing = this.grants.get(k);
    if (!existing) {
      return { ok: true, revoked: false, scope };
    }
    this.grants.delete(k);
    this.saveToDisk();
    this.recordAudit({
      userId,
      actor,
      action: "revoke",
      scope,
      level: existing.level,
      decision: "allow",
      detail: `Revoked grant ${existing.id} for "${scope}".`,
    });
    return { ok: true, revoked: true, scope, previousGrantId: existing.id };
  }

  revokeAll(params: {
    userId?: string;
    allUsers?: boolean;
    revokedBy: string;
    reason?: string;
  }): { ok: boolean; revokedCount: number; scopes: string[] } {
    const revokedScopes: string[] = [];
    for (const [k, g] of Array.from(this.grants.entries())) {
      if (params.allUsers || g.userId === params.userId) {
        this.grants.delete(k);
        revokedScopes.push(g.scope);
      }
    }
    if (revokedScopes.length > 0) {
      this.saveToDisk();
    }
    this.recordAudit({
      userId: params.allUsers ? "all-users" : (params.userId || "local-default"),
      actor: params.revokedBy,
      action: "revoke_all",
      scope: "*",
      level: 2,
      decision: "allow",
      detail: `Revoked ${revokedScopes.length} active grant(s): ${params.reason || "Revoke-all requested"}.`,
    });
    return { ok: true, revokedCount: revokedScopes.length, scopes: revokedScopes };
  }

  listActiveGrants(options: { userId: string; isAdmin?: boolean; includeAll?: boolean }): PermissionGrantRecord[] {
    const now = Date.now();
    const out: PermissionGrantRecord[] = [];
    for (const [k, g] of Array.from(this.grants.entries())) {
      if (g.revokedAt || now > g.expiresAt) {
        this.grants.delete(k);
        continue;
      }
      if ((options.isAdmin && options.includeAll) || g.userId === options.userId) {
        out.push({ ...g });
      }
    }
    return out.sort((a, b) => b.grantedAt - a.grantedAt);
  }

  getAuditHistory(options: { userId: string; isAdmin?: boolean; includeAll?: boolean; limit?: number }): PermissionAuditEntry[] {
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    const filtered = options.isAdmin && options.includeAll
      ? this.auditEntries
      : this.auditEntries.filter((e) => e.userId === options.userId);
    return filtered.slice(0, limit).map((e) => ({ ...e }));
  }

  inspectScope(options: { userId: string; scope: string; isAdmin?: boolean }) {
    const scopeKey = String(options.scope || "").trim();
    const activeGrants = this.listActiveGrants({ userId: options.userId, isAdmin: options.isAdmin });
    const activeMap = new Map(activeGrants.filter((g) => g.userId === options.userId).map((g) => [g.scope, g]));

    const domainMembers = DOMAIN_SCOPE_GROUPS[scopeKey];
    if (domainMembers) {
      const scopes = domainMembers
        .map((s) => PERMISSION_SCOPES[s])
        .filter(Boolean)
        .map((s) => ({
          ...s,
          activeGrant: activeMap.has(s.scope),
          grant: activeMap.get(s.scope) || null,
        }));
      return {
        ok: true,
        kind: "domain" as const,
        scope: scopeKey,
        scopes,
        activeGrantCount: scopes.filter((s) => s.activeGrant).length,
      };
    }

    const def = PERMISSION_SCOPES[scopeKey];
    if (!def) {
      return { ok: false, status: 404, error: `Unknown permission scope "${scopeKey}".` };
    }
    const grant = activeMap.get(def.scope) || null;
    return {
      ok: true,
      kind: "scope" as const,
      scope: def.scope,
      definition: { ...def, activeGrant: Boolean(grant) },
      grant,
    };
  }

  inspect(options: { userId: string; isAdmin?: boolean; includeAll?: boolean; auditLimit?: number }) {
    const activeGrants = this.listActiveGrants(options);
    const activeSet = new Set(
      activeGrants.filter((g) => g.userId === options.userId).map((g) => g.scope),
    );
    const scopes = Object.values(PERMISSION_SCOPES).map((s) => ({
      ...s,
      activeGrant: activeSet.has(s.scope),
    }));
    return {
      ok: true,
      userId: options.userId,
      levels: PERMISSION_LEVELS_METADATA,
      activeGrants,
      scopes,
      restrictedScopes: scopes.filter((s) => s.level === 3),
      audit: this.getAuditHistory({
        userId: options.userId,
        isAdmin: options.isAdmin,
        includeAll: options.includeAll,
        limit: options.auditLimit ?? 40,
      }),
    };
  }

  buildCapabilityRegistry(options: {
    userId: string;
    localAgentConnected: boolean;
    localAgentCapabilities?: Record<string, unknown> | null;
  }): {
    ok: boolean;
    levels: typeof PERMISSION_LEVELS_METADATA;
    localAgentConnected: boolean;
    summary: {
      total: number;
      level1Autonomous: number;
      level2Confirmation: number;
      level3Restricted: number;
      activeGrants: number;
    };
    entries: CapabilityRegistryEntry[];
    scopes: Array<PermissionScopeDefinition & { activeGrant: boolean }>;
  } {
    const activeGrants = this.listActiveGrants({ userId: options.userId });
    const activeSet = new Set(activeGrants.map((g) => g.scope));
    const entries: CapabilityRegistryEntry[] = [];

    const systemToolNames = new Set([
      "list_directory",
      "search_files",
      "copy_file",
      "make_directory",
      "list_processes",
      "list_services",
      "get_installed_apps",
    ]);

    for (const def of Object.values(ALLOWLISTED_TOOLS)) {
      const scope = TOOL_SCOPE_MAP[def.name] || (def.riskLevel === "low" ? "desktop.status" : "privileged.action");
      const scopeDef = PERMISSION_SCOPES[scope];
      const level: PermissionLevel = scopeDef ? scopeDef.level : def.riskLevel === "low" ? 1 : 2;
      entries.push({
        id: `tool:${def.name}`,
        kind: systemToolNames.has(def.name) ? "system_tool" : "tool",
        name: def.name,
        label: def.label,
        description: def.description,
        category: def.category,
        scope,
        level,
        levelKey: levelToKey(level),
        riskLevel: def.riskLevel,
        reversible: def.reversible,
        requiresLocalAgent: def.requiresLocalAgent,
        grantable: scopeDef ? scopeDef.grantable : false,
        timeoutMs: def.timeoutMs,
        activeGrant: activeSet.has(scope),
        available: def.requiresLocalAgent ? options.localAgentConnected || systemToolNames.has(def.name) : true,
      });
    }

    // Structured terminal tiers
    entries.push(
      {
        id: "terminal:inspect",
        kind: "terminal_tier",
        name: "terminal_inspect",
        label: "Terminal Inspection (argv, shell=False)",
        description: "Safe read-only commands (ls, pwd, ps, df, free, uname, cat/grep non-secret files, find without -exec/-delete).",
        category: "terminal",
        scope: "terminal.inspect",
        level: 1,
        levelKey: "level_1_autonomous",
        riskLevel: "low",
        reversible: true,
        requiresLocalAgent: false,
        grantable: false,
        activeGrant: false,
        available: true,
      },
      {
        id: "terminal:dev_read",
        kind: "terminal_tier",
        name: "terminal_dev_read",
        label: "Developer Read-Only Commands (argv, shell=False)",
        description: "Read-only git (status/log/diff/show), runtime versions, systemctl status, package listing.",
        category: "developer",
        scope: "terminal.dev_read",
        level: 1,
        levelKey: "level_1_autonomous",
        riskLevel: "low",
        reversible: true,
        requiresLocalAgent: false,
        grantable: false,
        activeGrant: false,
        available: true,
      },
      {
        id: "terminal:dev_mutate",
        kind: "terminal_tier",
        name: "terminal_dev_mutate",
        label: "Developer Build/Test/Mutate Commands (argv, shell=False)",
        description: "Mutating dev commands (npm/bun build/test/install, git add/commit, pytest, make, cargo).",
        category: "developer",
        scope: "terminal.dev_mutate",
        level: 2,
        levelKey: "level_2_confirmation",
        riskLevel: "medium",
        reversible: true,
        requiresLocalAgent: false,
        grantable: true,
        activeGrant: activeSet.has("terminal.dev_mutate"),
        available: true,
      },
      {
        id: "terminal:mutating",
        kind: "terminal_tier",
        name: "terminal_execute_mutating",
        label: "Explicitly Approved Mutating Commands (argv, shell=False)",
        description: "Other non-restricted mutating commands requiring per-action SHA-256 bound approval.",
        category: "terminal",
        scope: "terminal.execute_mutating",
        level: 2,
        levelKey: "level_2_confirmation",
        riskLevel: "high",
        reversible: false,
        requiresLocalAgent: false,
        grantable: false,
        activeGrant: false,
        available: true,
      },
    );

    // Explicit Level 3 hard-blocked rules
    for (const s of Object.values(PERMISSION_SCOPES)) {
      if (s.level !== 3) continue;
      entries.push({
        id: `restricted:${s.scope}`,
        kind: "restricted_rule",
        name: s.scope,
        label: s.label,
        description: s.description,
        category: "restricted",
        scope: s.scope,
        level: 3,
        levelKey: "level_3_restricted",
        riskLevel: "high",
        reversible: false,
        requiresLocalAgent: false,
        grantable: false,
        activeGrant: false,
        available: false,
      });
    }

    const level1Autonomous = entries.filter((e) => e.level === 1).length;
    const level2Confirmation = entries.filter((e) => e.level === 2).length;
    const level3Restricted = entries.filter((e) => e.level === 3).length;

    return {
      ok: true,
      levels: PERMISSION_LEVELS_METADATA,
      localAgentConnected: options.localAgentConnected,
      summary: {
        total: entries.length,
        level1Autonomous,
        level2Confirmation,
        level3Restricted,
        activeGrants: activeGrants.length,
      },
      entries,
      scopes: Object.values(PERMISSION_SCOPES).map((s) => ({
        ...s,
        activeGrant: activeSet.has(s.scope),
      })),
    };
  }
}
