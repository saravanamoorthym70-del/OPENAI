import {
  ALLOWLISTED_TOOLS,
  validateToolArguments,
  type RiskLevel,
  type ToolDefinition,
} from "./safety.ts";
import {
  PERMISSION_SCOPES,
  TOOL_SCOPE_MAP,
  type PermissionLevel,
} from "./permissionManager.ts";
import { SYSTEM_TOOL_NAMES } from "./systemTools.ts";

const SYSTEM_TOOL_SET = new Set<string>(SYSTEM_TOOL_NAMES);

export type UniversalToolDomain =
  | "browser"
  | "desktop"
  | "filesystem"
  | "terminal"
  | "apps"
  | "system"
  | "vision"
  | "engineering"
  | "memory"
  | "research";

export type ExecutionEnvironment = "local_node" | "local_agent" | "cloud_or_local";

export interface UniversalToolDescriptor {
  id: string;
  label: string;
  domain: UniversalToolDomain;
  description: string;
  inputSchema: Record<string, string>;
  outputSchema: Record<string, string>;
  permissionScope: string;
  permissionLevel: PermissionLevel;
  riskLevel: RiskLevel;
  executionEnv: ExecutionEnvironment;
  timeoutMs: number;
  cancellable: boolean;
  reversible: boolean;
  mutating: boolean;
  requiresLocalAgent: boolean;
  verificationStrategy: string;
  sourceModule: string;
  canonicalId?: string;
  aliases?: string[];
}

export const TOOL_CANONICAL_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  launch_app: "open_application",
  mouse_move: "move_mouse",
  mouse_click: "click_element",
  mouse_double_click: "double_click_element",
  mouse_right_click: "right_click_element",
  mouse_scroll: "scroll_screen",
  keyboard_type: "type_text",
  media_control: "control_media",
  clipboard_read: "read_clipboard",
  clipboard_write: "write_clipboard",
  inspect_accessibility: "inspect_accessibility_tree",
  run_command: "run_terminal_command",
});

const INPUT_SCHEMAS: Record<string, Record<string, string>> = {
  open_url: { url: "string (https:// or loopback http://)", service: "string?", query: "string?", autoplay: "boolean?" },
  open_application: { app: "string (allowlisted app name or desktop id)" },
  launch_app: { app: "string" },
  close_app: { app: "string" },
  open_document: { path: "string (confined path)" },
  find_recent_documents: { query: "string?", limit: "number?" },
  list_directory: { path: "string?", showHidden: "boolean?", limit: "number?" },
  search_files: { path: "string?", query: "string?", extension: "string?", maxDepth: "number?", limit: "number?" },
  read_file: { path: "string (confined non-sensitive path)" },
  create_file: { path: "string", content: "string?", overwrite: "boolean?" },
  copy_file: { source: "string", destination: "string", overwrite: "boolean?" },
  make_directory: { path: "string", parents: "boolean?" },
  move_file: { source: "string", destination: "string", overwrite: "boolean?" },
  rename_file: { path: "string", newName: "string", overwrite: "boolean?" },
  delete_file: { path: "string (moves to Trash)" },
  list_processes: { filter: "string?", limit: "number?" },
  list_services: { scope: "'system' | 'user'?", filter: "string?", limit: "number?" },
  get_installed_apps: { filter: "string?", limit: "number?" },
  run_command: { command: "string (single executable)", args: "string[]?", cwd: "string?", timeoutMs: "number?" },
  run_terminal_command: { command: "string (single executable)", args: "string[]?", cwd: "string?", timeoutMs: "number?" },
  capture_screen: { mode: "'full' | 'window'?", maxWidth: "number?" },
  read_ocr: { lang: "string?" },
  inspect_accessibility_tree: {},
  inspect_accessibility: {},
  find_visible_element: { query: "string", intendedAction: "string?" },
  list_windows: {},
  focus_window: { title: "string" },
  move_mouse: { x: "number?", y: "number?", position: "string?", relative: "boolean?", dx: "number?", dy: "number?" },
  click_element: { target: "string?", x: "number?", y: "number?", atCurrentPointer: "boolean?" },
  double_click_element: { target: "string?", x: "number?", y: "number?", atCurrentPointer: "boolean?" },
  right_click_element: { target: "string?", x: "number?", y: "number?", atCurrentPointer: "boolean?" },
  type_text: { text: "string" },
  press_key: { keys: "string[]" },
  scroll_screen: { direction: "'up' | 'down' | 'left' | 'right'", amount: "number?" },
  read_clipboard: {},
  write_clipboard: { text: "string" },
  control_media: { action: "string", amount: "number?" },
  set_brightness: { level: "number (5..100)" },
  set_brightness_relative: { direction: "'increase' | 'decrease'", amount: "number" },
  set_volume: { level: "number (0..100)" },
  mute_audio: { muted: "boolean" },
  get_brightness: {},
  get_system_stats: {},
  get_network_status: {},
  get_desktop_status: {},
  toggle_wifi: { enabled: "boolean?" },
  toggle_bluetooth: { enabled: "boolean?" },
  lock_screen: {},
  system_power: { action: "'lock' | 'suspend' | 'reboot' | 'shutdown'" },
  install_package: { packageName: "string" },
  download_file: { url: "string", filename: "string?" },
  privileged_action: { summary: "string" },
  cancel_current_action: {},
};

const READ_ONLY_ALLOWLISTED = new Set<string>([
  "get_desktop_status",
  "capture_screen",
  "read_ocr",
  "inspect_accessibility_tree",
  "inspect_accessibility",
  "find_visible_element",
  "list_windows",
  "get_brightness",
  "get_system_stats",
  "get_network_status",
  "list_processes",
  "list_services",
  "get_installed_apps",
  "list_directory",
  "search_files",
  "find_recent_documents",
  "read_file",
  "read_clipboard",
  "clipboard_read",
  "cancel_current_action",
]);

function inferDomain(def: ToolDefinition): UniversalToolDomain {
  const n = def.name;
  if (n === "open_url") return "browser";
  if (n === "run_command" || n === "run_terminal_command") return "terminal";
  if (n === "open_application" || n === "launch_app" || n === "close_app" || n === "get_installed_apps") return "apps";
  if (
    n === "list_directory" ||
    n === "search_files" ||
    n === "read_file" ||
    n === "create_file" ||
    n === "copy_file" ||
    n === "make_directory" ||
    n === "move_file" ||
    n === "rename_file" ||
    n === "delete_file" ||
    n === "open_document" ||
    n === "find_recent_documents"
  ) {
    return "filesystem";
  }
  if (def.category === "screen" || def.category === "accessibility") {
    return n === "list_windows" ? "desktop" : "vision";
  }
  if (def.category === "input" || def.category === "clipboard" || def.category === "media" || n === "focus_window") {
    return "desktop";
  }
  return "system";
}

function inferVerification(id: string, domain: UniversalToolDomain, mutating: boolean): string {
  if (id === "open_url") return "confirm_agent_dispatch_and_url_safety";
  if (id === "create_file" || id === "copy_file" || id === "make_directory") return "verify_target_path_exists";
  if (id === "run_command" || id === "run_terminal_command" || id === "eng_run_check") return "inspect_exit_code_and_redacted_output";
  if (id === "eng_apply_patch") return "verify_backup_and_diff_hash";
  if (id === "eng_rollback_patch") return "verify_backup_restored";
  if (id === "capture_screen" || id === "read_ocr") return "verify_frame_hash_or_ocr_present";
  if (domain === "filesystem" && !mutating) return "verify_structured_entries_returned";
  if (id === "set_brightness" || id === "set_brightness_relative") return "read_back_sysfs_brightness";
  if (mutating) return "verify_tool_ok_and_post_observation";
  return "verify_structured_output_ok";
}

const EXTRA_UAE_TOOLS: UniversalToolDescriptor[] = [
  {
    id: "eng_repo_status",
    label: "Repository Status",
    domain: "engineering",
    description: "Read git branch, working tree status, and top-level workspace entries.",
    inputSchema: {},
    outputSchema: { isGitRepo: "boolean", branch: "string", changes: "string[]" },
    permissionScope: "fs.list",
    permissionLevel: 1,
    riskLevel: "low",
    executionEnv: "local_node",
    timeoutMs: 10_000,
    cancellable: true,
    reversible: true,
    mutating: false,
    requiresLocalAgent: false,
    verificationStrategy: "verify_structured_output_ok",
    sourceModule: "server/developerMode.ts",
  },
  {
    id: "eng_list_files",
    label: "List Workspace Files",
    domain: "engineering",
    description: "List workspace source files with safe exclusion rules and bounded count.",
    inputSchema: { query: "string?", limit: "number?", subDir: "string?" },
    outputSchema: { files: "string[]" },
    permissionScope: "fs.search",
    permissionLevel: 1,
    riskLevel: "low",
    executionEnv: "local_node",
    timeoutMs: 10_000,
    cancellable: true,
    reversible: true,
    mutating: false,
    requiresLocalAgent: false,
    verificationStrategy: "verify_structured_entries_returned",
    sourceModule: "server/developerMode.ts",
  },
  {
    id: "eng_read_file",
    label: "Read Workspace File",
    domain: "engineering",
    description: "Read a bounded UTF-8 file inside the workspace root (secrets blocked).",
    inputSchema: { path: "string (relative workspace path)" },
    outputSchema: { ok: "boolean", content: "string" },
    permissionScope: "fs.read",
    permissionLevel: 1,
    riskLevel: "low",
    executionEnv: "local_node",
    timeoutMs: 8_000,
    cancellable: true,
    reversible: true,
    mutating: false,
    requiresLocalAgent: false,
    verificationStrategy: "verify_structured_output_ok",
    sourceModule: "server/developerMode.ts",
  },
  {
    id: "eng_preview_patch",
    label: "Preview Code Patch",
    domain: "engineering",
    description: "Generate a unified diff preview for a proposed workspace file edit without writing.",
    inputSchema: { path: "string", content: "string" },
    outputSchema: { ok: "boolean", diff: "string" },
    permissionScope: "fs.read",
    permissionLevel: 1,
    riskLevel: "low",
    executionEnv: "local_node",
    timeoutMs: 8_000,
    cancellable: true,
    reversible: true,
    mutating: false,
    requiresLocalAgent: false,
    verificationStrategy: "verify_diff_generated",
    sourceModule: "server/developerMode.ts",
  },
  {
    id: "eng_apply_patch",
    label: "Apply Code Patch (With Backup)",
    domain: "engineering",
    description: "Apply a validated file patch inside the workspace with automatic rollback backup (requires L2 approval).",
    inputSchema: { path: "string", content: "string" },
    outputSchema: { ok: "boolean", backupId: "string" },
    permissionScope: "fs.overwrite",
    permissionLevel: 2,
    riskLevel: "high",
    executionEnv: "local_node",
    timeoutMs: 12_000,
    cancellable: false,
    reversible: true,
    mutating: true,
    requiresLocalAgent: false,
    verificationStrategy: "verify_backup_and_diff_hash",
    sourceModule: "server/developerMode.ts",
  },
  {
    id: "eng_rollback_patch",
    label: "Rollback Code Patch",
    domain: "engineering",
    description: "Restore a previously backed-up workspace file edit by backupId.",
    inputSchema: { backupId: "string" },
    outputSchema: { ok: "boolean", restoredPath: "string" },
    permissionScope: "fs.overwrite",
    permissionLevel: 2,
    riskLevel: "medium",
    executionEnv: "local_node",
    timeoutMs: 10_000,
    cancellable: false,
    reversible: true,
    mutating: true,
    requiresLocalAgent: false,
    verificationStrategy: "verify_backup_restored",
    sourceModule: "server/developerMode.ts",
  },
  {
    id: "eng_run_check",
    label: "Run Allowlisted Engineering Check",
    domain: "engineering",
    description: "Run one of the allowlisted repo checks (lint, build, test_server, test_frontend, test_python).",
    inputSchema: { check: "'lint' | 'build' | 'test_server' | 'test_frontend' | 'test_python'" },
    outputSchema: { ok: "boolean", exitCode: "number", output: "string" },
    permissionScope: "terminal.dev_read",
    permissionLevel: 1,
    riskLevel: "low",
    executionEnv: "local_node",
    timeoutMs: 120_000,
    cancellable: true,
    reversible: true,
    mutating: false,
    requiresLocalAgent: false,
    verificationStrategy: "inspect_exit_code_and_redacted_output",
    sourceModule: "server/developerMode.ts",
  },
  {
    id: "eng_analyze_repo",
    label: "Analyze Repository Intelligence",
    domain: "engineering",
    description: "Detect ecosystems, frameworks, entry points, API routes, schemas, dependency graph, and test suites (secrets excluded).",
    inputSchema: { refresh: "boolean?" },
    outputSchema: { ecosystems: "string[]", frameworks: "string[]", dependencyGraph: "object" },
    permissionScope: "fs.search",
    permissionLevel: 1,
    riskLevel: "low",
    executionEnv: "local_node",
    timeoutMs: 20_000,
    cancellable: true,
    reversible: true,
    mutating: false,
    requiresLocalAgent: false,
    verificationStrategy: "verify_structured_output_ok",
    sourceModule: "server/aeiEngine.ts",
  },
  {
    id: "eng_plan_task",
    label: "Build Engineering Plan",
    domain: "engineering",
    description: "Generate a structured engineering task plan with risk classification, affected files, testing strategy, and rollback plan.",
    inputSchema: { request: "string", useAi: "boolean?" },
    outputSchema: { planId: "string", taskType: "string", steps: "array" },
    permissionScope: "fs.read",
    permissionLevel: 1,
    riskLevel: "low",
    executionEnv: "cloud_or_local",
    timeoutMs: 20_000,
    cancellable: true,
    reversible: true,
    mutating: false,
    requiresLocalAgent: false,
    verificationStrategy: "verify_structured_output_ok",
    sourceModule: "server/aeiEngine.ts",
  },
  {
    id: "eng_diagnose_failure",
    label: "Diagnose Build/Test Failure",
    domain: "engineering",
    description: "Parse error output, locate file/line, trace dependency chain, and classify confirmed vs probable root cause.",
    inputSchema: { error: "string", attempt: "number?", maxAttempts: "number?" },
    outputSchema: { errorCategory: "string", confidence: "string", rootCause: "string" },
    permissionScope: "fs.read",
    permissionLevel: 1,
    riskLevel: "low",
    executionEnv: "cloud_or_local",
    timeoutMs: 15_000,
    cancellable: true,
    reversible: true,
    mutating: false,
    requiresLocalAgent: false,
    verificationStrategy: "verify_structured_output_ok",
    sourceModule: "server/aeiEngine.ts",
  },
  {
    id: "eng_select_tests",
    label: "Select Targeted Test Suites",
    domain: "engineering",
    description: "Select relevant unit, integration, typecheck, build, and security checks based on changed files.",
    inputSchema: { changedFiles: "string[]" },
    outputSchema: { selectedSuites: "array" },
    permissionScope: "terminal.dev_read",
    permissionLevel: 1,
    riskLevel: "low",
    executionEnv: "local_node",
    timeoutMs: 10_000,
    cancellable: true,
    reversible: true,
    mutating: false,
    requiresLocalAgent: false,
    verificationStrategy: "verify_structured_entries_returned",
    sourceModule: "server/aeiEngine.ts",
  },
  {
    id: "eng_security_scan",
    label: "Static Security & Protected-Path Scan",
    domain: "engineering",
    description: "Scan workspace or proposed patch for hardcoded secrets, unsafe sinks, shell=true, and protected path violations.",
    inputSchema: { planned_edits: "array?" },
    outputSchema: { findings: "array", summary: "object" },
    permissionScope: "fs.search",
    permissionLevel: 1,
    riskLevel: "low",
    executionEnv: "local_node",
    timeoutMs: 20_000,
    cancellable: true,
    reversible: true,
    mutating: false,
    requiresLocalAgent: false,
    verificationStrategy: "verify_structured_output_ok",
    sourceModule: "server/aeiEngine.ts",
  },
  {
    id: "memory_search",
    label: "Search User Memory",
    domain: "memory",
    description: "Search user-isolated, project-scoped memories without exposing other users' data.",
    inputSchema: { query: "string", limit: "number?" },
    outputSchema: { items: "MemoryItem[]" },
    permissionScope: "desktop.status",
    permissionLevel: 1,
    riskLevel: "low",
    executionEnv: "local_node",
    timeoutMs: 4_000,
    cancellable: true,
    reversible: true,
    mutating: false,
    requiresLocalAgent: false,
    verificationStrategy: "verify_structured_entries_returned",
    sourceModule: "server/memoryStore.ts",
  },
  {
    id: "memory_store",
    label: "Store User Memory",
    domain: "memory",
    description: "Save a secret-redacted note or task outcome to user-isolated project memory.",
    inputSchema: { content: "string", category: "string?" },
    outputSchema: { ok: "boolean", id: "string" },
    permissionScope: "desktop.status",
    permissionLevel: 1,
    riskLevel: "low",
    executionEnv: "local_node",
    timeoutMs: 4_000,
    cancellable: false,
    reversible: true,
    mutating: true,
    requiresLocalAgent: false,
    verificationStrategy: "verify_structured_output_ok",
    sourceModule: "server/memoryStore.ts",
  },
  {
    id: "web_research",
    label: "Grounded Web Research",
    domain: "research",
    description: "Run live grounded research via configured AI provider (Gemini / NVIDIA fallback).",
    inputSchema: { query: "string", language: "string?" },
    outputSchema: { source: "string", answer: "string" },
    permissionScope: "desktop.status",
    permissionLevel: 1,
    riskLevel: "low",
    executionEnv: "cloud_or_local",
    timeoutMs: 25_000,
    cancellable: true,
    reversible: true,
    mutating: false,
    requiresLocalAgent: false,
    verificationStrategy: "verify_non_empty_grounded_answer",
    sourceModule: "server/companionRouter.ts",
  },
];

const ALLOWLISTED_CHECKS = new Set(["lint", "build", "test_server", "test_frontend", "test_python"]);

export class UniversalToolRegistry {
  private readonly entries = new Map<string, UniversalToolDescriptor>();

  constructor() {
    this.discoverAndRegister();
  }

  private discoverAndRegister(): void {
    // 1. Discover every existing allowlisted tool (desktop, browser, filesystem, terminal, apps, system, vision)
    for (const def of Object.values(ALLOWLISTED_TOOLS)) {
      const domain = inferDomain(def);
      const permissionScope = TOOL_SCOPE_MAP[def.name] || (def.riskLevel === "low" ? "desktop.status" : "privileged.action");
      const scopeDef = PERMISSION_SCOPES[permissionScope];
      const permissionLevel: PermissionLevel = scopeDef?.level ?? (def.riskLevel === "high" ? 2 : 1);
      const mutating = !READ_ONLY_ALLOWLISTED.has(def.name);
      const isSystemTool = SYSTEM_TOOL_SET.has(def.name);
      const executionEnv: ExecutionEnvironment =
        def.name === "run_command" || def.name === "run_terminal_command" || isSystemTool
          ? "local_node"
          : def.requiresLocalAgent
            ? "local_agent"
            : "local_node";
      const sourceModule =
        def.name === "run_command" || def.name === "run_terminal_command"
          ? "server/terminalExecutor.ts"
          : isSystemTool
            ? "server/systemTools.ts"
            : def.requiresLocalAgent
              ? "local_agent/ultron_linux_agent.py"
              : "server/safety.ts";

      this.entries.set(def.name, {
        id: def.name,
        label: def.label,
        domain,
        description: def.description,
        inputSchema: INPUT_SCHEMAS[def.name] ?? { args: "Record<string, unknown>" },
        outputSchema: { ok: "boolean", data: "unknown", error: "string?" },
        permissionScope,
        permissionLevel,
        riskLevel: def.riskLevel,
        executionEnv,
        timeoutMs: def.timeoutMs,
        cancellable: true,
        reversible: def.reversible,
        mutating,
        requiresLocalAgent: def.requiresLocalAgent,
        verificationStrategy: inferVerification(def.name, domain, mutating),
        sourceModule,
      });
    }

    // 2. Discover engineering, memory, and research adapters (no duplication of underlying implementations)
    for (const extra of EXTRA_UAE_TOOLS) {
      if (!this.entries.has(extra.id)) {
        this.entries.set(extra.id, extra);
      }
    }

    // 3. Reconcile backward-compatible aliases with their canonical descriptors
    const aliasesByCanonical = new Map<string, string[]>();
    for (const [aliasId, canonicalId] of Object.entries(TOOL_CANONICAL_ALIASES)) {
      const aliasEntry = this.entries.get(aliasId);
      const canonicalEntry = this.entries.get(canonicalId);
      if (!aliasEntry || !canonicalEntry) continue;

      aliasEntry.canonicalId = canonicalId;
      aliasEntry.domain = canonicalEntry.domain;
      aliasEntry.permissionScope = canonicalEntry.permissionScope;
      aliasEntry.permissionLevel = canonicalEntry.permissionLevel;
      aliasEntry.riskLevel = canonicalEntry.riskLevel;
      aliasEntry.mutating = canonicalEntry.mutating;
      aliasEntry.reversible = canonicalEntry.reversible;
      aliasEntry.verificationStrategy = canonicalEntry.verificationStrategy;

      const list = aliasesByCanonical.get(canonicalId) ?? [];
      list.push(aliasId);
      aliasesByCanonical.set(canonicalId, list);
    }
    for (const [canonicalId, aliasList] of aliasesByCanonical.entries()) {
      const canonicalEntry = this.entries.get(canonicalId);
      if (canonicalEntry) {
        canonicalEntry.aliases = aliasList.sort();
      }
    }
  }

  has(toolId: string): boolean {
    return this.entries.has(toolId);
  }

  resolve(toolId: string): UniversalToolDescriptor | null {
    return this.entries.get(toolId) ?? null;
  }

  resolveCanonical(toolId: string): UniversalToolDescriptor | null {
    const entry = this.entries.get(toolId);
    if (!entry) return null;
    if (entry.canonicalId) {
      return this.entries.get(entry.canonicalId) ?? entry;
    }
    return entry;
  }

  list(filter?: { domain?: UniversalToolDomain; level?: PermissionLevel }): UniversalToolDescriptor[] {
    const out: UniversalToolDescriptor[] = [];
    for (const entry of this.entries.values()) {
      if (filter?.domain && entry.domain !== filter.domain) continue;
      if (filter?.level && entry.permissionLevel !== filter.level) continue;
      out.push(entry);
    }
    return out;
  }

  getSummary() {
    const byDomain: Record<string, number> = {};
    const byLevel: Record<string, number> = { level1: 0, level2: 0, level3: 0 };
    let aliasCount = 0;
    for (const entry of this.entries.values()) {
      byDomain[entry.domain] = (byDomain[entry.domain] ?? 0) + 1;
      if (entry.permissionLevel === 1) byLevel.level1 += 1;
      else if (entry.permissionLevel === 2) byLevel.level2 += 1;
      else byLevel.level3 += 1;
      if (entry.canonicalId) aliasCount += 1;
    }
    return {
      total: this.entries.size,
      canonicalCount: this.entries.size - aliasCount,
      aliasCount,
      byDomain,
      byLevel,
      restrictedScopes: Object.values(PERMISSION_SCOPES)
        .filter((s) => s.level === 3)
        .map((s) => s.scope),
    };
  }

  validateInvocation(
    toolId: string,
    rawArgs: Record<string, unknown>,
  ): { ok: true; tool: UniversalToolDescriptor; args: Record<string, unknown> } | { ok: false; error: string } {
    const tool = this.resolve(toolId);
    if (!tool) {
      return { ok: false, error: `Unregistered capability "${toolId}". AI may only invoke registered tools.` };
    }

    if (ALLOWLISTED_TOOLS[toolId]) {
      const check = validateToolArguments(toolId, rawArgs);
      if (!check.ok) {
        return { ok: false, error: check.error };
      }
      return { ok: true, tool, args: check.args };
    }

    // Strict input validation for engineering / memory / research tools
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    switch (toolId) {
      case "eng_repo_status":
        return { ok: true, tool, args: {} };
      case "eng_list_files": {
        const out: Record<string, unknown> = {};
        if (typeof args.query === "string") out.query = args.query.slice(0, 120);
        if (typeof args.subDir === "string") {
          if (args.subDir.includes("..") || args.subDir.startsWith("/")) {
            return { ok: false, error: "eng_list_files.subDir must be a relative workspace path without '..'." };
          }
          out.subDir = args.subDir.trim();
        }
        if (typeof args.limit === "number" && Number.isFinite(args.limit)) {
          out.limit = Math.max(1, Math.min(200, Math.round(args.limit)));
        }
        return { ok: true, tool, args: out };
      }
      case "eng_read_file": {
        const rel = typeof args.path === "string" ? args.path.trim() : "";
        if (!rel || rel.includes("\0") || rel.includes("..") || rel.startsWith("/")) {
          return { ok: false, error: "eng_read_file.path must be a relative workspace path without '..'." };
        }
        return { ok: true, tool, args: { path: rel } };
      }
      case "eng_preview_patch":
      case "eng_apply_patch": {
        const rel = typeof args.path === "string" ? args.path.trim() : "";
        if (!rel || rel.includes("\0") || rel.includes("..") || rel.startsWith("/")) {
          return { ok: false, error: `${toolId}.path must be a relative workspace path without '..'.` };
        }
        if (typeof args.content !== "string") {
          return { ok: false, error: `${toolId}.content must be a string.` };
        }
        return { ok: true, tool, args: { path: rel, content: args.content } };
      }
      case "eng_rollback_patch": {
        const backupId = typeof args.backupId === "string" ? args.backupId.trim() : "";
        if (!backupId || !/^[A-Za-z0-9_.-]+$/.test(backupId)) {
          return { ok: false, error: "eng_rollback_patch.backupId must be a valid backup identifier." };
        }
        return { ok: true, tool, args: { backupId } };
      }
      case "eng_run_check": {
        const check = typeof args.check === "string" ? args.check.trim() : "";
        if (!ALLOWLISTED_CHECKS.has(check)) {
          return { ok: false, error: `eng_run_check.check must be one of: ${Array.from(ALLOWLISTED_CHECKS).join(", ")}.` };
        }
        return { ok: true, tool, args: { check } };
      }
      case "memory_search": {
        const query = typeof args.query === "string" ? args.query.trim().slice(0, 240) : "";
        const limit = typeof args.limit === "number" && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(20, Math.round(args.limit)))
          : 5;
        return { ok: true, tool, args: { query, limit } };
      }
      case "memory_store": {
        const content = typeof args.content === "string" ? args.content.trim().slice(0, 2000) : "";
        if (!content) return { ok: false, error: "memory_store.content is required." };
        const category = typeof args.category === "string" ? args.category.trim() : "task_history";
        return { ok: true, tool, args: { content, category } };
      }
      case "web_research": {
        const query = typeof args.query === "string" ? args.query.trim().slice(0, 400) : "";
        if (!query) return { ok: false, error: "web_research.query is required." };
        const language = typeof args.language === "string" ? args.language.trim() : "en-IN";
        return { ok: true, tool, args: { query, language } };
      }
      default:
        return { ok: false, error: `No validator registered for capability "${toolId}".` };
    }
  }
}
