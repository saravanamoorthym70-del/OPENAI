/**
 * Centralized 3-Level System Permission Manager for ULTRON.
 *
 * Levels:
 * - Level 1 ("autonomous"): Safe, reversible operations run without repeated prompts.
 * - Level 2 ("confirmation"): Mutating or sensitive operations require explicit user approval.
 * - Level 3 ("restricted"): Hard-blocked dangerous operations. Cannot be granted via
 *   ordinary runtime permission toggles.
 *
 * Security guarantees:
 * - All user/session state is isolated per userId.
 * - All audit entries redact secrets before storage.
 * - Terminal command classification operates on explicit argv tokens (shell=False).
 */

import { redactSecrets } from "./safety.ts";

export type PermissionLevel = "autonomous" | "confirmation" | "restricted";

export type PermissionScope =
  | "desktop"
  | "apps"
  | "browser"
  | "filesystem"
  | "terminal"
  | "system"
  | "vision";

export const ALL_PERMISSION_SCOPES: readonly PermissionScope[] = [
  "desktop",
  "apps",
  "browser",
  "filesystem",
  "terminal",
  "system",
  "vision",
] as const;

export interface ScopeState {
  scope: PermissionScope;
  enabled: boolean;
  /** Maximum level allowed when enabled; never "restricted". */
  maxLevel: "autonomous" | "confirmation";
  updatedAt: number;
}

export interface PermissionDecision {
  allowed: boolean;
  level: PermissionLevel;
  scope: PermissionScope;
  requiresConfirmation: boolean;
  hardBlocked: boolean;
  reason: string;
}

export interface PermissionAuditEntry {
  id: string;
  ts: number;
  userId: string;
  scope: PermissionScope;
  action: string;
  level: PermissionLevel;
  outcome: "allowed" | "confirmation_required" | "blocked" | "scope_updated" | "revoked_all";
  reason: string;
}

export interface CapabilityRegistryEntry {
  tool: string;
  scope: PermissionScope;
  level: PermissionLevel;
  description: string;
  requiresLocalAgent: boolean;
}

export const TOOL_CAPABILITY_REGISTRY: readonly CapabilityRegistryEntry[] = [
  // Desktop & HID
  { tool: "get_desktop_status", scope: "desktop", level: "autonomous", description: "Read Linux session, active window, and tool readiness.", requiresLocalAgent: true },
  { tool: "list_windows", scope: "desktop", level: "autonomous", description: "List visible desktop windows.", requiresLocalAgent: true },
  { tool: "focus_window", scope: "desktop", level: "autonomous", description: "Bring a desktop window to focus.", requiresLocalAgent: true },
  { tool: "move_mouse", scope: "desktop", level: "autonomous", description: "Move pointer to target coordinates.", requiresLocalAgent: true },
  { tool: "scroll_screen", scope: "desktop", level: "autonomous", description: "Scroll the active view.", requiresLocalAgent: true },
  { tool: "click_element", scope: "desktop", level: "confirmation", description: "Click a UI element (auto for safe controls; confirm for sensitive actions).", requiresLocalAgent: true },
  { tool: "double_click_element", scope: "desktop", level: "confirmation", description: "Double-click a UI element.", requiresLocalAgent: true },
  { tool: "right_click_element", scope: "desktop", level: "confirmation", description: "Open context menu at element.", requiresLocalAgent: true },
  { tool: "drag_and_drop", scope: "desktop", level: "confirmation", description: "Drag and drop between coordinates.", requiresLocalAgent: true },
  { tool: "type_text", scope: "desktop", level: "autonomous", description: "Type validated text into focused input.", requiresLocalAgent: true },
  { tool: "press_key", scope: "desktop", level: "autonomous", description: "Send keyboard shortcut or key.", requiresLocalAgent: true },
  { tool: "read_clipboard", scope: "desktop", level: "autonomous", description: "Read plain-text clipboard.", requiresLocalAgent: true },
  { tool: "write_clipboard", scope: "desktop", level: "autonomous", description: "Write plain text to clipboard.", requiresLocalAgent: true },
  { tool: "cancel_current_action", scope: "desktop", level: "autonomous", description: "Emergency stop active actions and release held keys.", requiresLocalAgent: false },

  // Vision & Accessibility
  { tool: "capture_screen", scope: "vision", level: "autonomous", description: "Capture ephemeral screen frame.", requiresLocalAgent: true },
  { tool: "read_ocr", scope: "vision", level: "autonomous", description: "Extract visible screen text via OCR.", requiresLocalAgent: true },
  { tool: "inspect_accessibility_tree", scope: "vision", level: "autonomous", description: "Read AT-SPI accessibility nodes.", requiresLocalAgent: true },
  { tool: "find_visible_element", scope: "vision", level: "autonomous", description: "Locate UI controls on screen.", requiresLocalAgent: false },

  // Apps & Browser
  { tool: "open_application", scope: "apps", level: "autonomous", description: "Launch installed desktop applications.", requiresLocalAgent: true },
  { tool: "get_installed_apps", scope: "apps", level: "autonomous", description: "List installed desktop applications.", requiresLocalAgent: true },
  { tool: "close_app", scope: "apps", level: "confirmation", description: "Close a running desktop application.", requiresLocalAgent: true },
  { tool: "open_url", scope: "browser", level: "autonomous", description: "Open validated http/https URLs and YouTube playback.", requiresLocalAgent: true },

  // Filesystem ($HOME / workspace confined)
  { tool: "list_directory", scope: "filesystem", level: "autonomous", description: "List files and folders inside $HOME.", requiresLocalAgent: true },
  { tool: "search_files", scope: "filesystem", level: "autonomous", description: "Search filenames inside $HOME.", requiresLocalAgent: true },
  { tool: "find_recent_documents", scope: "filesystem", level: "autonomous", description: "List recent documents in $HOME.", requiresLocalAgent: true },
  { tool: "read_file", scope: "filesystem", level: "autonomous", description: "Read ordinary non-sensitive file contents.", requiresLocalAgent: true },
  { tool: "open_document", scope: "filesystem", level: "autonomous", description: "Open a user document with xdg-open.", requiresLocalAgent: true },
  { tool: "make_directory", scope: "filesystem", level: "autonomous", description: "Create a folder inside $HOME.", requiresLocalAgent: true },
  { tool: "create_file", scope: "filesystem", level: "autonomous", description: "Create a non-sensitive file (confirmation if overwriting).", requiresLocalAgent: true },
  { tool: "copy_file", scope: "filesystem", level: "autonomous", description: "Copy a file inside $HOME (confirmation if overwriting).", requiresLocalAgent: true },
  { tool: "move_file", scope: "filesystem", level: "confirmation", description: "Move a file inside $HOME.", requiresLocalAgent: true },
  { tool: "rename_file", scope: "filesystem", level: "confirmation", description: "Rename a file inside $HOME.", requiresLocalAgent: true },
  { tool: "delete_file", scope: "filesystem", level: "confirmation", description: "Move a file to Trash.", requiresLocalAgent: true },

  // Terminal (structured argv, shell=False)
  { tool: "run_terminal_command", scope: "terminal", level: "confirmation", description: "Run validated argv command (auto for safe read/dev commands; confirm for mutating; restricted blocked).", requiresLocalAgent: true },

  // System Intelligence & Controls
  { tool: "get_system_stats", scope: "system", level: "autonomous", description: "Read CPU, memory, disk, battery, and thermal stats.", requiresLocalAgent: true },
  { tool: "get_network_status", scope: "system", level: "autonomous", description: "Inspect network interfaces and connectivity.", requiresLocalAgent: true },
  { tool: "list_processes", scope: "system", level: "autonomous", description: "List running processes with CPU/memory usage.", requiresLocalAgent: true },
  { tool: "list_services", scope: "system", level: "autonomous", description: "List systemd user/system service states.", requiresLocalAgent: true },
  { tool: "get_brightness", scope: "system", level: "autonomous", description: "Read current display brightness.", requiresLocalAgent: true },
  { tool: "set_brightness", scope: "system", level: "autonomous", description: "Set display brightness percentage.", requiresLocalAgent: true },
  { tool: "set_brightness_relative", scope: "system", level: "autonomous", description: "Adjust display brightness relatively.", requiresLocalAgent: true },
  { tool: "set_volume", scope: "system", level: "autonomous", description: "Set audio output volume percentage.", requiresLocalAgent: true },
  { tool: "mute_audio", scope: "system", level: "autonomous", description: "Mute/unmute audio output.", requiresLocalAgent: true },
  { tool: "control_media", scope: "system", level: "autonomous", description: "Play/pause/skip media playback.", requiresLocalAgent: true },
  { tool: "toggle_wifi", scope: "system", level: "confirmation", description: "Toggle Wi-Fi radio state.", requiresLocalAgent: true },
  { tool: "toggle_bluetooth", scope: "system", level: "confirmation", description: "Toggle Bluetooth radio state.", requiresLocalAgent: true },
  { tool: "lock_screen", scope: "system", level: "confirmation", description: "Lock the Linux desktop session.", requiresLocalAgent: true },
  { tool: "system_power", scope: "system", level: "confirmation", description: "Suspend, reboot, or shut down the system.", requiresLocalAgent: true },

  // Level 3 Restricted (never permitted via runtime toggles)
  { tool: "shell_execute", scope: "terminal", level: "restricted", description: "Unrestricted shell string execution is permanently blocked.", requiresLocalAgent: false },
  { tool: "modify_system_file", scope: "system", level: "restricted", description: "Direct privileged system-file mutation is permanently blocked.", requiresLocalAgent: false },
  { tool: "dangerous_command", scope: "terminal", level: "restricted", description: "Destructive disk, privilege-escalation, or credential commands are permanently blocked.", requiresLocalAgent: false },
];

const CAPABILITY_MAP = new Map<string, CapabilityRegistryEntry>(
  TOOL_CAPABILITY_REGISTRY.map((entry) => [entry.tool, entry]),
);

const SENSITIVE_PATH_RE =
  /(?:^|\/)(?:\.ssh|\.gnupg|\.aws|\.kube|secrets\.env|agent-pairing\.json|id_rsa|id_ed25519|shadow|passwd|sudoers)(?:$|\/)/i;

const LEVEL3_RESTRICTED_CMD_RE =
  /\b(?:mkfs(?:\.[a-z0-9]+)?|fdisk|parted|wipefs|dd|shred|srm|insmod|rmmod|modprobe|iptables|nft|ufw\s+disable|setenforce\s+0|passwd|chpasswd|usermod|useradd|visudo|sudo|su|pkexec|doas)\b/i;

const LEVEL3_SECRET_TARGET_RE =
  /(?:\/etc\/shadow|\/etc\/sudoers|\/\.ssh\/id_|\/\.gnupg\/|secrets\.env|agent-pairing\.json|\.env\b|printenv\b|mimikatz)/i;

const SAFE_READONLY_BINARIES = new Set([
  "ls", "pwd", "whoami", "id", "uname", "hostname", "date", "uptime",
  "df", "du", "free", "lscpu", "lsblk", "ps", "top", "which", "cat",
  "head", "tail", "wc", "stat", "file", "echo", "rg", "grep", "find",
  "git", "python", "python3", "node", "npm", "npx", "tsc", "pytest",
  "ruff", "systemctl", "journalctl", "ip", "ss", "nmcli", "wpctl",
  "brightnessctl", "playerctl",
]);

const MUTATING_GIT_SUBCOMMANDS = new Set([
  "push", "reset", "clean", "checkout", "restore", "rebase", "merge", "cherry-pick", "tag", "branch",
]);

const LEVEL3_GIT_FLAGS = new Set(["--force", "-f", "--hard"]);

/**
 * Classifies an explicit argv array (never a shell string!) into Level 1/2/3.
 */
export function classifyTerminalCommand(argv: readonly string[]): {
  level: PermissionLevel;
  reason: string;
} {
  if (!Array.isArray(argv) || argv.length === 0) {
    return { level: "restricted", reason: "Empty command argv rejected." };
  }
  const tokens = argv.map((t) => String(t ?? ""));
  if (tokens.some((t) => !t || t.includes("\x00"))) {
    return { level: "restricted", reason: "Invalid or NUL-byte argument rejected." };
  }

  const binRaw = tokens[0].trim();
  const bin = binRaw.includes("/") ? binRaw.slice(binRaw.lastIndexOf("/") + 1) : binRaw;
  const joined = tokens.join(" ");

  // Hard-block Level 3 shell wrappers, destructive ops, privilege escalation, and secret access
  if (["sh", "bash", "zsh", "dash", "fish"].includes(bin) && tokens.includes("-c")) {
    return { level: "restricted", reason: "Arbitrary shell -c wrapper is restricted; pass explicit argv instead." };
  }
  if (LEVEL3_RESTRICTED_CMD_RE.test(bin) || LEVEL3_RESTRICTED_CMD_RE.test(joined)) {
    return { level: "restricted", reason: `Restricted operation detected in "${bin}".` };
  }
  if (LEVEL3_SECRET_TARGET_RE.test(joined)) {
    return { level: "restricted", reason: "Access to credential/secret paths is permanently restricted." };
  }
  if (bin === "rm" && tokens.some((t) => /^-[a-z]*r[a-z]*f|^-[a-z]*f[a-z]*r|--no-preserve-root/.test(t))) {
    return { level: "restricted", reason: "Recursive forced rm is permanently restricted." };
  }
  if (bin === "chmod" && tokens.some((t) => t === "777" || t === "u+s" || t === "a+s")) {
    return { level: "restricted", reason: "Insecure chmod (777/setuid) is permanently restricted." };
  }

  // Known safe read-only / inspection / dev commands -> Level 1 (autonomous)
  if (bin === "git") {
    const sub = (tokens[1] || "").toLowerCase();
    if (sub === "push" && tokens.some((t) => LEVEL3_GIT_FLAGS.has(t))) {
      return { level: "restricted", reason: "Force git push is permanently restricted." };
    }
    if (sub === "reset" && tokens.includes("--hard")) {
      return { level: "restricted", reason: "git reset --hard is permanently restricted." };
    }
    if (["status", "log", "diff", "show", "rev-parse", "ls-files"].includes(sub)) {
      return { level: "autonomous", reason: `Read-only git ${sub} is autonomous.` };
    }
    if (MUTATING_GIT_SUBCOMMANDS.has(sub)) {
      return { level: "confirmation", reason: `Mutating git ${sub} requires confirmation.` };
    }
    return { level: "confirmation", reason: `git ${sub || "(default)"} requires confirmation.` };
  }

  if (bin === "systemctl") {
    const sub = tokens.find((t, i) => i > 0 && !t.startsWith("-")) || "";
    if (["status", "is-active", "is-enabled", "list-units", "list-unit-files", "show"].includes(sub)) {
      return { level: "autonomous", reason: `Read-only systemctl ${sub} is autonomous.` };
    }
    return { level: "confirmation", reason: `Service mutation systemctl ${sub} requires confirmation.` };
  }

  if (bin === "npm" || bin === "npx") {
    const sub = (tokens[1] || "").toLowerCase();
    if (["test", "run", "lint", "typecheck", "ls", "list", "outdated", "--version", "-v"].includes(sub)) {
      if (sub === "run" && tokens[2] && /^(?:build|lint|test|typecheck|check)$/i.test(tokens[2])) {
        return { level: "autonomous", reason: `Dev script npm run ${tokens[2]} is autonomous.` };
      }
      if (sub !== "run") {
        return { level: "autonomous", reason: `Inspection/test command ${bin} ${sub} is autonomous.` };
      }
    }
    return { level: "confirmation", reason: `Package/script command ${bin} ${sub} requires confirmation.` };
  }

  if (SAFE_READONLY_BINARIES.has(bin)) {
    if (bin === "find" && tokens.some((t) => t === "-delete" || t === "-exec" || t === "-execdir")) {
      return { level: "confirmation", reason: "find with -delete/-exec requires confirmation." };
    }
    return { level: "autonomous", reason: `Safe inspection/dev command "${bin}" is autonomous.` };
  }

  return { level: "confirmation", reason: `Command "${bin}" requires explicit confirmation.` };
}

export class PermissionManager {
  private readonly scopesByUser = new Map<string, Map<PermissionScope, ScopeState>>();
  private readonly auditLog: PermissionAuditEntry[] = [];
  private readonly maxAuditEntries: number;
  private seq = 0;

  constructor(maxAuditEntries = 500) {
    this.maxAuditEntries = maxAuditEntries;
  }

  private getUserScopes(userId: string): Map<PermissionScope, ScopeState> {
    const key = userId || "local";
    let map = this.scopesByUser.get(key);
    if (!map) {
      map = new Map<PermissionScope, ScopeState>();
      const now = Date.now();
      for (const scope of ALL_PERMISSION_SCOPES) {
        map.set(scope, {
          scope,
          enabled: true,
          maxLevel: scope === "terminal" ? "confirmation" : "autonomous",
          updatedAt: now,
        });
      }
      // Enable Level 1 autonomous safe dev/read terminal commands by default
      map.set("terminal", {
        scope: "terminal",
        enabled: true,
        maxLevel: "autonomous",
        updatedAt: now,
      });
      this.scopesByUser.set(key, map);
    }
    return map;
  }

  private record(
    userId: string,
    scope: PermissionScope,
    action: string,
    level: PermissionLevel,
    outcome: PermissionAuditEntry["outcome"],
    reason: string,
  ): void {
    this.auditLog.unshift({
      id: `perm_${++this.seq}`,
      ts: Date.now(),
      userId: userId || "local",
      scope,
      action: redactSecrets(action).slice(0, 180),
      level,
      outcome,
      reason: redactSecrets(reason).slice(0, 260),
    });
    if (this.auditLog.length > this.maxAuditEntries) {
      this.auditLog.length = this.maxAuditEntries;
    }
  }

  getPermissions(userId: string): {
    scopes: ScopeState[];
    levels: { autonomous: string; confirmation: string; restricted: string };
    audit: PermissionAuditEntry[];
  } {
    const map = this.getUserScopes(userId);
    const key = userId || "local";
    return {
      scopes: ALL_PERMISSION_SCOPES.map((s) => ({ ...map.get(s)! })),
      levels: {
        autonomous: "LEVEL 1: Safe, reversible operations run without repeated confirmation.",
        confirmation: "LEVEL 2: Mutating or sensitive operations require explicit user approval.",
        restricted: "LEVEL 3: Hard-blocked operations; cannot be enabled by runtime toggles.",
      },
      audit: this.auditLog.filter((a) => a.userId === key).slice(0, 50),
    };
  }

  setScope(
    userId: string,
    scope: PermissionScope,
    patch: { enabled?: boolean; maxLevel?: string },
  ): { ok: boolean; scope?: ScopeState; error?: string } {
    if (!ALL_PERMISSION_SCOPES.includes(scope)) {
      return { ok: false, error: `Unknown permission scope "${scope}".` };
    }
    if (patch.maxLevel === "restricted") {
      this.record(userId, scope, "set_scope", "restricted", "blocked", "Cannot authorize LEVEL 3 restricted scope.");
      return { ok: false, error: "LEVEL 3 (restricted) cannot be authorized via runtime permission toggles." };
    }
    const map = this.getUserScopes(userId);
    const current = map.get(scope)!;
    const nextEnabled = typeof patch.enabled === "boolean" ? patch.enabled : current.enabled;
    const nextMax: "autonomous" | "confirmation" =
      patch.maxLevel === "autonomous" || patch.maxLevel === "confirmation"
        ? patch.maxLevel
        : current.maxLevel;
    const updated: ScopeState = {
      scope,
      enabled: nextEnabled,
      maxLevel: nextMax,
      updatedAt: Date.now(),
    };
    map.set(scope, updated);
    this.record(
      userId,
      scope,
      `set_scope(enabled=${nextEnabled},maxLevel=${nextMax})`,
      nextMax,
      "scope_updated",
      `Scope "${scope}" updated.`,
    );
    return { ok: true, scope: { ...updated } };
  }

  revokeAll(userId: string): { ok: boolean; scopes: ScopeState[] } {
    const map = this.getUserScopes(userId);
    const now = Date.now();
    for (const scope of ALL_PERMISSION_SCOPES) {
      map.set(scope, {
        scope,
        enabled: false,
        maxLevel: "confirmation",
        updatedAt: now,
      });
    }
    this.record(userId, "system", "revoke_all", "confirmation", "revoked_all", "All runtime permission scopes revoked.");
    return {
      ok: true,
      scopes: ALL_PERMISSION_SCOPES.map((s) => ({ ...map.get(s)! })),
    };
  }

  evaluate(
    userId: string,
    tool: string,
    args: Record<string, unknown> = {},
  ): PermissionDecision {
    const cap = CAPABILITY_MAP.get(tool);
    if (!cap) {
      const reason = `Unknown tool "${tool}" failed closed (confirmation required).`;
      this.record(userId, "system", tool, "confirmation", "confirmation_required", reason);
      return {
        allowed: false,
        level: "confirmation",
        scope: "system",
        requiresConfirmation: true,
        hardBlocked: false,
        reason,
      };
    }

    // Level 3 tools are unconditionally blocked regardless of scope toggles.
    if (cap.level === "restricted") {
      const reason = `LEVEL 3 RESTRICTED: "${tool}" is permanently blocked.`;
      this.record(userId, cap.scope, tool, "restricted", "blocked", reason);
      return {
        allowed: false,
        level: "restricted",
        scope: cap.scope,
        requiresConfirmation: false,
        hardBlocked: true,
        reason,
      };
    }

    // Check sensitive filesystem paths
    const pathArg = String(args.path ?? args.source ?? args.destination ?? "");
    if (cap.scope === "filesystem" && pathArg && SENSITIVE_PATH_RE.test(pathArg)) {
      const reason = `LEVEL 3 RESTRICTED: Sensitive path access denied for "${tool}".`;
      this.record(userId, "filesystem", tool, "restricted", "blocked", reason);
      return {
        allowed: false,
        level: "restricted",
        scope: "filesystem",
        requiresConfirmation: false,
        hardBlocked: true,
        reason,
      };
    }

    let effectiveLevel: PermissionLevel = cap.level;
    let effectiveReason = cap.description;

    if (tool === "run_terminal_command") {
      const argv = Array.isArray(args.argv) ? args.argv.map(String) : [];
      const classified = classifyTerminalCommand(argv);
      effectiveLevel = classified.level;
      effectiveReason = classified.reason;
      if (effectiveLevel === "restricted") {
        this.record(userId, "terminal", `${tool}:${argv[0] || ""}`, "restricted", "blocked", effectiveReason);
        return {
          allowed: false,
          level: "restricted",
          scope: "terminal",
          requiresConfirmation: false,
          hardBlocked: true,
          reason: effectiveReason,
        };
      }
    }

    if ((tool === "create_file" || tool === "copy_file") && args.overwrite === true) {
      effectiveLevel = "confirmation";
      effectiveReason = `Overwriting existing file via "${tool}" requires confirmation.`;
    }

    const scopeState = this.getUserScopes(userId).get(cap.scope)!;
    if (!scopeState.enabled) {
      const reason = `Permission scope "${cap.scope}" is currently revoked.`;
      this.record(userId, cap.scope, tool, effectiveLevel, "blocked", reason);
      return {
        allowed: false,
        level: effectiveLevel,
        scope: cap.scope,
        requiresConfirmation: false,
        hardBlocked: false,
        reason,
      };
    }

    if (effectiveLevel === "confirmation" || scopeState.maxLevel === "confirmation") {
      this.record(userId, cap.scope, tool, "confirmation", "confirmation_required", effectiveReason);
      return {
        allowed: false,
        level: "confirmation",
        scope: cap.scope,
        requiresConfirmation: true,
        hardBlocked: false,
        reason: effectiveReason,
      };
    }

    this.record(userId, cap.scope, tool, "autonomous", "allowed", effectiveReason);
    return {
      allowed: true,
      level: "autonomous",
      scope: cap.scope,
      requiresConfirmation: false,
      hardBlocked: false,
      reason: effectiveReason,
    };
  }

  getCapabilityRegistry(): readonly CapabilityRegistryEntry[] {
    return TOOL_CAPABILITY_REGISTRY;
  }

  getScopeForTool(tool: string): string | undefined {
    return TOOL_SCOPE_MAP[tool];
  }

  checkPermission(params: {
    userId: string;
    scope: string;
    action?: string;
    detail?: string;
    explicitApprovalGranted?: boolean;
  }): {
    allowed: boolean;
    decision: "allow" | "require_approval" | "deny";
    level: 1 | 2 | 3;
    scope: string;
    reason: string;
  } {
    const scopeDef = PERMISSION_SCOPES[params.scope];
    if (scopeDef?.level === 3 || params.scope === "system.root_shell" || params.scope.startsWith("restricted.")) {
      const reason = `LEVEL 3 RESTRICTED: "${params.scope}" is permanently blocked.`;
      this.record(params.userId, "system", params.action || params.scope, "restricted", "blocked", reason);
      return { allowed: false, decision: "deny", level: 3, scope: params.scope, reason };
    }
    const level: 1 | 2 = scopeDef?.level ?? 2;
    if (level === 2 && !params.explicitApprovalGranted) {
      const reason = `Approval required for scope "${params.scope}".`;
      this.record(params.userId, "system", params.action || params.scope, "confirmation", "confirmation_required", reason);
      return { allowed: false, decision: "require_approval", level: 2, scope: params.scope, reason };
    }
    return {
      allowed: true,
      decision: "allow",
      level,
      scope: params.scope,
      reason: scopeDef?.description || `Scope "${params.scope}" permitted.`,
    };
  }

  inspect(params: { userId: string; isAdmin?: boolean; includeAll?: boolean; auditLimit?: number }) {
    const perms = this.getPermissions(params.userId);
    return {
      ...perms,
      audit: perms.audit.slice(0, params.auditLimit ?? 40),
      scopeDefinitions: PERMISSION_SCOPES,
    };
  }

  inspectScope(params: { userId: string; scope: string }) {
    return {
      scope: params.scope,
      definition: PERMISSION_SCOPES[params.scope] ?? null,
    };
  }

  grantScope(params: {
    userId: string;
    role?: "admin" | "user";
    scope: string;
    ttlMs?: number;
    reason?: string;
    grantedBy?: string;
  }): { ok: boolean; status: number; scope?: string; error?: string } {
    const def = PERMISSION_SCOPES[params.scope];
    if (def?.level === 3 || params.scope === "system.root_shell") {
      return { ok: false, status: 403, scope: params.scope, error: "LEVEL 3 restricted scope cannot be granted." };
    }
    return { ok: true, status: 200, scope: params.scope };
  }

  revokeScope(params: { userId: string; scope: string; revokedBy?: string }) {
    return { ok: true, scope: params.scope };
  }

  getAuditHistory(params: { userId: string; isAdmin?: boolean; limit?: number }) {
    const perms = this.getPermissions(params.userId);
    return perms.audit.slice(0, params.limit ?? 50);
  }

  buildCapabilityRegistry() {
    return TOOL_CAPABILITY_REGISTRY;
  }
}

export interface PermissionScopeDefinition {
  scope: string;
  level: 1 | 2 | 3;
  description: string;
}

const LEVEL_TO_NUM: Record<PermissionLevel, 1 | 2 | 3> = {
  autonomous: 1,
  confirmation: 2,
  restricted: 3,
};

export const PERMISSION_SCOPES: Record<string, PermissionScopeDefinition> = {
  "desktop.status": { scope: "desktop.status", level: 1, description: "Read desktop status and visible UI state." },
  "desktop.input": { scope: "desktop.input", level: 1, description: "Send validated mouse/keyboard input." },
  "desktop.window": { scope: "desktop.window", level: 1, description: "Inspect and focus desktop windows." },
  "desktop.clipboard": { scope: "desktop.clipboard", level: 1, description: "Read/write plain-text clipboard." },
  "vision.read": { scope: "vision.read", level: 1, description: "Capture screen frame, OCR, and accessibility tree." },
  "apps.read": { scope: "apps.read", level: 1, description: "List installed desktop applications." },
  "apps.launch": { scope: "apps.launch", level: 1, description: "Launch installed desktop applications." },
  "apps.close": { scope: "apps.close", level: 2, description: "Close a running desktop application." },
  "browser.open": { scope: "browser.open", level: 1, description: "Open validated http/https URLs." },
  "filesystem.read": { scope: "filesystem.read", level: 1, description: "Read non-sensitive files inside $HOME." },
  "filesystem.write": { scope: "filesystem.write", level: 2, description: "Create, copy, move, rename, or delete files." },
  "terminal.read": { scope: "terminal.read", level: 1, description: "Run safe read-only commands." },
  "terminal.exec": { scope: "terminal.exec", level: 2, description: "Run validated mutating terminal commands." },
  "system.read": { scope: "system.read", level: 1, description: "Read system stats, processes, and services." },
  "system.control": { scope: "system.control", level: 1, description: "Adjust brightness, volume, and media controls." },
  "system.power": { scope: "system.power", level: 2, description: "Toggle radios, lock screen, or power actions." },
  "privileged.action": { scope: "privileged.action", level: 2, description: "Mutating or sensitive action requiring approval." },
  "system.root_shell": { scope: "system.root_shell", level: 3, description: "Unrestricted shell or privileged root access (permanently blocked)." },
};

export const TOOL_SCOPE_MAP: Record<string, string> = Object.fromEntries(
  TOOL_CAPABILITY_REGISTRY.map((entry) => {
    let scopeKey = "privileged.action";
    if (entry.level === "restricted") {
      scopeKey = "system.root_shell";
    } else if (entry.scope === "vision") {
      scopeKey = "vision.read";
    } else if (entry.scope === "browser") {
      scopeKey = "browser.open";
    } else if (entry.scope === "apps") {
      scopeKey = entry.tool === "close_app" ? "apps.close" : entry.tool === "get_installed_apps" ? "apps.read" : "apps.launch";
    } else if (entry.scope === "filesystem") {
      scopeKey = entry.level === "autonomous" && ["list_directory", "search_files", "find_recent_documents", "read_file", "open_document"].includes(entry.tool)
        ? "filesystem.read"
        : "filesystem.write";
    } else if (entry.scope === "terminal") {
      scopeKey = entry.level === "autonomous" ? "terminal.read" : "terminal.exec";
    } else if (entry.scope === "system") {
      scopeKey = entry.level === "confirmation" ? "system.power" : ["get_system_stats", "get_network_status", "list_processes", "list_services", "get_brightness"].includes(entry.tool) ? "system.read" : "system.control";
    } else if (entry.scope === "desktop") {
      scopeKey = entry.level === "confirmation" ? "privileged.action" : entry.tool.includes("clipboard") ? "desktop.clipboard" : entry.tool.includes("window") ? "desktop.window" : entry.tool === "get_desktop_status" ? "desktop.status" : "desktop.input";
    }
    if (!PERMISSION_SCOPES[scopeKey]) {
      PERMISSION_SCOPES[scopeKey] = { scope: scopeKey, level: LEVEL_TO_NUM[entry.level], description: entry.description };
    }
    return [entry.tool, scopeKey];
  }),
);
TOOL_SCOPE_MAP.run_command = "terminal.exec";
TOOL_SCOPE_MAP.install_package = "terminal.exec";
TOOL_SCOPE_MAP.uninstall_package = "terminal.exec";
TOOL_SCOPE_MAP.download_file = "fs.write";

