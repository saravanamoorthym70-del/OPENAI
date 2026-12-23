import crypto from "node:crypto";

export type RiskLevel = "low" | "medium" | "high";

export type ToolCategory =
  | "screen"
  | "accessibility"
  | "input"
  | "system"
  | "document"
  | "clipboard"
  | "media"
  | "restricted";

export interface ToolDefinition {
  name: string;
  label: string;
  description: string;
  riskLevel: RiskLevel;
  category: ToolCategory;
  requiresLocalAgent: boolean;
  reversible: boolean;
  timeoutMs: number;
}

export const ALLOWLISTED_TOOLS: Record<string, ToolDefinition> = {
  // --- Phase 2 Core Computer-Use Tool Registry ---
  get_desktop_status: {
    name: "get_desktop_status",
    label: "Get Desktop Status",
    description: "Read local Linux desktop session state, active window, display info, and available tools.",
    riskLevel: "low",
    category: "system",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 4000,
  },
  capture_screen: {
    name: "capture_screen",
    label: "Capture Screen",
    description: "Capture an ephemeral resized frame of the active screen or selected window.",
    riskLevel: "low",
    category: "screen",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 8000,
  },
  inspect_accessibility_tree: {
    name: "inspect_accessibility_tree",
    label: "Inspect Accessibility Tree",
    description: "Inspect visible applications, dialogs, buttons, menus, and text fields via Linux AT-SPI.",
    riskLevel: "low",
    category: "accessibility",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 6000,
  },
  find_visible_element: {
    name: "find_visible_element",
    label: "Find Visible Element",
    description: "Locate a UI target by accessibility tree, app semantics, OCR/vision, then coordinate fallback.",
    riskLevel: "low",
    category: "accessibility",
    requiresLocalAgent: false,
    reversible: true,
    timeoutMs: 5000,
  },
  open_application: {
    name: "open_application",
    label: "Open Application",
    description: "Launch an allowlisted desktop application safely without shell execution.",
    riskLevel: "medium",
    category: "system",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 8000,
  },
  open_document: {
    name: "open_document",
    label: "Open Document",
    description: "Open a user document confined inside the home directory using xdg-open.",
    riskLevel: "medium",
    category: "document",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 6000,
  },
  move_mouse: {
    name: "move_mouse",
    label: "Move Mouse Pointer",
    description: "Move the desktop mouse pointer to validated coordinates or screen center.",
    riskLevel: "medium",
    category: "input",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 5000,
  },
  click_element: {
    name: "click_element",
    label: "Click Element",
    description: "Click a verified UI element by semantic target, current pointer, or validated coordinates.",
    riskLevel: "medium",
    category: "input",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 5000,
  },
  double_click_element: {
    name: "double_click_element",
    label: "Double-Click Element",
    description: "Double-click a verified UI element by semantic target or validated coordinates.",
    riskLevel: "medium",
    category: "input",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 5000,
  },
  right_click_element: {
    name: "right_click_element",
    label: "Right-Click Element",
    description: "Open a context menu on a verified UI element.",
    riskLevel: "medium",
    category: "input",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 5000,
  },
  type_text: {
    name: "type_text",
    label: "Type Text",
    description: "Type validated text into the focused desktop text field.",
    riskLevel: "medium",
    category: "input",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 8000,
  },
  press_key: {
    name: "press_key",
    label: "Press Key / Shortcut",
    description: "Send a validated key or keyboard shortcut (e.g. Return, Ctrl+L, Ctrl+S).",
    riskLevel: "medium",
    category: "input",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 5000,
  },
  scroll_screen: {
    name: "scroll_screen",
    label: "Scroll Screen",
    description: "Scroll the active desktop view up, down, left, or right.",
    riskLevel: "medium",
    category: "input",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 5000,
  },
  read_clipboard: {
    name: "read_clipboard",
    label: "Read Clipboard",
    description: "Read current plain-text clipboard content.",
    riskLevel: "low",
    category: "clipboard",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 4000,
  },
  write_clipboard: {
    name: "write_clipboard",
    label: "Update Clipboard",
    description: "Copy plain text to the system clipboard.",
    riskLevel: "medium",
    category: "clipboard",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 4000,
  },
  control_media: {
    name: "control_media",
    label: "Control Media Playback",
    description: "Play, pause, skip, or adjust audio volume on the host desktop.",
    riskLevel: "medium",
    category: "media",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 4000,
  },
  set_brightness: {
    name: "set_brightness",
    label: "Adjust Display Brightness",
    description: "Set display brightness between 5% and 100% and verify the new level.",
    riskLevel: "medium",
    category: "system",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 4000,
  },
  set_brightness_relative: {
    name: "set_brightness_relative",
    label: "Adjust Brightness Relatively",
    description: "Increase or decrease display brightness by a percentage delta and verify the updated level.",
    riskLevel: "low",
    category: "system",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 4000,
  },
  lock_screen: {
    name: "lock_screen",
    label: "Lock Desktop Screen",
    description: "Lock the active GNOME/Linux user session immediately.",
    riskLevel: "high",
    category: "system",
    requiresLocalAgent: true,
    reversible: false,
    timeoutMs: 4000,
  },
  cancel_current_action: {
    name: "cancel_current_action",
    label: "Cancel Current Action",
    description: "Immediately cancel active and queued desktop actions and release held keys.",
    riskLevel: "low",
    category: "system",
    requiresLocalAgent: false,
    reversible: true,
    timeoutMs: 2000,
  },

  // --- Preserved Phase 1 Compatibility Tools ---
  read_ocr: {
    name: "read_ocr",
    label: "Read Screen Text (OCR)",
    description: "Extract visible text from the current screen using local Tesseract OCR.",
    riskLevel: "low",
    category: "screen",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 12000,
  },
  inspect_accessibility: {
    name: "inspect_accessibility",
    label: "Inspect Accessibility Tree",
    description: "Read visible windows, buttons, menus, and controls via Linux AT-SPI.",
    riskLevel: "low",
    category: "accessibility",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 6000,
  },
  list_windows: {
    name: "list_windows",
    label: "List Open Windows",
    description: "List currently visible desktop windows.",
    riskLevel: "low",
    category: "accessibility",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 4000,
  },
  get_brightness: {
    name: "get_brightness",
    label: "Get Screen Brightness",
    description: "Read the current display brightness percentage.",
    riskLevel: "low",
    category: "system",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 4000,
  },
  find_recent_documents: {
    name: "find_recent_documents",
    label: "Find Recent Documents",
    description: "Search recently accessed user documents within the home directory.",
    riskLevel: "low",
    category: "document",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 6000,
  },
  launch_app: {
    name: "launch_app",
    label: "Launch Application",
    description: "Launch an allowlisted desktop application by desktop ID or name.",
    riskLevel: "medium",
    category: "system",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 8000,
  },
  mouse_move: {
    name: "mouse_move",
    label: "Move Mouse Pointer",
    description: "Move the desktop pointer to a specified screen coordinate.",
    riskLevel: "medium",
    category: "input",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 5000,
  },
  mouse_click: {
    name: "mouse_click",
    label: "Click UI Control",
    description: "Perform a single mouse click at the specified screen coordinate.",
    riskLevel: "medium",
    category: "input",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 5000,
  },
  mouse_double_click: {
    name: "mouse_double_click",
    label: "Double-Click UI Control",
    description: "Perform a double click at the specified screen coordinate.",
    riskLevel: "medium",
    category: "input",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 5000,
  },
  mouse_right_click: {
    name: "mouse_right_click",
    label: "Right-Click UI Control",
    description: "Open a context menu via right click at the specified coordinate.",
    riskLevel: "medium",
    category: "input",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 5000,
  },
  mouse_scroll: {
    name: "mouse_scroll",
    label: "Scroll Active View",
    description: "Scroll horizontally or vertically in the active window.",
    riskLevel: "medium",
    category: "input",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 5000,
  },
  keyboard_type: {
    name: "keyboard_type",
    label: "Type Text",
    description: "Type text into the currently focused desktop field.",
    riskLevel: "medium",
    category: "input",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 8000,
  },
  keyboard_shortcut: {
    name: "keyboard_shortcut",
    label: "Press Keyboard Shortcut",
    description: "Send a validated keyboard shortcut (for example Ctrl+S or Alt+Tab).",
    riskLevel: "medium",
    category: "input",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 5000,
  },
  focus_window: {
    name: "focus_window",
    label: "Focus Window",
    description: "Switch desktop focus to an open window matching the given title.",
    riskLevel: "medium",
    category: "accessibility",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 5000,
  },
  media_control: {
    name: "media_control",
    label: "Control Media Playback",
    description: "Play, pause, skip, or adjust audio volume on the host desktop.",
    riskLevel: "medium",
    category: "media",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 4000,
  },
  read_file: {
    name: "read_file",
    label: "Read File",
    description: "Read a UTF-8 text file confined inside the user home directory.",
    riskLevel: "low",
    category: "document",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 5000,
  },
  create_file: {
    name: "create_file",
    label: "Create File",
    description: "Create a text file inside the user home directory (overwrite requires approval).",
    riskLevel: "medium",
    category: "document",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 5000,
  },
  move_file: {
    name: "move_file",
    label: "Move File",
    description: "Move a file or directory inside the user home directory (overwrite requires approval).",
    riskLevel: "medium",
    category: "document",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 6000,
  },
  rename_file: {
    name: "rename_file",
    label: "Rename File",
    description: "Rename a file inside its current directory within the user home directory (overwrite requires approval).",
    riskLevel: "medium",
    category: "document",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 6000,
  },
  delete_file: {
    name: "delete_file",
    label: "Delete File",
    description: "Move a user file to Trash (explicit confirmation required).",
    riskLevel: "high",
    category: "restricted",
    requiresLocalAgent: true,
    reversible: false,
    timeoutMs: 6000,
  },
  send_message: {
    name: "send_message",
    label: "Send Message",
    description: "Send an external message (explicit confirmation required).",
    riskLevel: "high",
    category: "restricted",
    requiresLocalAgent: true,
    reversible: false,
    timeoutMs: 8000,
  },
  send_email: {
    name: "send_email",
    label: "Send Email",
    description: "Send an email to an external recipient (explicit confirmation required).",
    riskLevel: "high",
    category: "restricted",
    requiresLocalAgent: true,
    reversible: false,
    timeoutMs: 8000,
  },
  install_package: {
    name: "install_package",
    label: "Install Software Package",
    description: "Install a software package (explicit confirmation required).",
    riskLevel: "high",
    category: "restricted",
    requiresLocalAgent: true,
    reversible: false,
    timeoutMs: 15000,
  },
  download_file: {
    name: "download_file",
    label: "Download File to Downloads",
    description: "Download an http/https file strictly into ~/Downloads/ with SHA-256 verification (explicit confirmation required).",
    riskLevel: "high",
    category: "document",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 30000,
  },
  privileged_action: {
    name: "privileged_action",
    label: "Privileged System Change",
    description: "Protected administrative change requiring explicit confirmation.",
    riskLevel: "high",
    category: "restricted",
    requiresLocalAgent: true,
    reversible: false,
    timeoutMs: 10000,
  },
  // --- Release 12 Jarvis Mode Hardware & System Controls ---
  get_system_stats: {
    name: "get_system_stats",
    label: "Get System Stats",
    description: "Read local CPU load, RAM, disk, battery percentage, charging status, and thermal sensors.",
    riskLevel: "low",
    category: "system",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 4000,
  },
  set_volume: {
    name: "set_volume",
    label: "Set Audio Volume",
    description: "Set desktop audio output volume to a target percentage (0-100%) via wpctl or pactl.",
    riskLevel: "medium",
    category: "media",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 4000,
  },
  mute_audio: {
    name: "mute_audio",
    label: "Mute / Unmute Audio",
    description: "Mute, unmute, or toggle desktop audio sink mute via wpctl or pactl.",
    riskLevel: "medium",
    category: "media",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 4000,
  },
  get_network_status: {
    name: "get_network_status",
    label: "Get Network & Radio Status",
    description: "Inspect Wi-Fi, Bluetooth, and active NetworkManager connections.",
    riskLevel: "low",
    category: "system",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 4000,
  },
  toggle_wifi: {
    name: "toggle_wifi",
    label: "Toggle Wi-Fi Radio",
    description: "Enable or disable the host Wi-Fi radio via nmcli/rfkill (requires confirmation).",
    riskLevel: "high",
    category: "restricted",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 5000,
  },
  toggle_bluetooth: {
    name: "toggle_bluetooth",
    label: "Toggle Bluetooth Radio",
    description: "Enable or disable the host Bluetooth radio via rfkill/bluetoothctl (requires confirmation).",
    riskLevel: "high",
    category: "restricted",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 5000,
  },
  close_app: {
    name: "close_app",
    label: "Close Application",
    description: "Gracefully close a running desktop window or application (requires confirmation).",
    riskLevel: "high",
    category: "restricted",
    requiresLocalAgent: true,
    reversible: false,
    timeoutMs: 6000,
  },
  system_power: {
    name: "system_power",
    label: "System Power Control",
    description: "Lock, suspend, reboot, or shut down the Linux host (mandatory confirmation).",
    riskLevel: "high",
    category: "restricted",
    requiresLocalAgent: true,
    reversible: false,
    timeoutMs: 6000,
  },
  clipboard_read: {
    name: "clipboard_read",
    label: "Read Clipboard",
    description: "Read current plain-text clipboard content via wl-paste or xclip.",
    riskLevel: "low",
    category: "clipboard",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 4000,
  },
  clipboard_write: {
    name: "clipboard_write",
    label: "Write Clipboard",
    description: "Write plain text to the system clipboard via wl-copy or xclip.",
    riskLevel: "medium",
    category: "clipboard",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 4000,
  },
  open_url: {
    name: "open_url",
    label: "Open Web URL",
    description: "Open a safe https:// URL (such as YouTube search or playback) in the desktop default browser.",
    riskLevel: "low",
    category: "system",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 6000,
  },
  drag_and_drop: {
    name: "drag_and_drop",
    label: "Drag and Drop",
    description: "Drag a UI item from validated start coordinates to target coordinates (supports normalized 0..1000).",
    riskLevel: "medium",
    category: "input",
    requiresLocalAgent: true,
    reversible: true,
    timeoutMs: 6000,
  },
  // --- Autonomous Linux Control: System, File & Structured Terminal Tools ---
  list_directory: {
    name: "list_directory",
    label: "List Directory",
    description: "List files and subdirectories inside a confined workspace or home directory.",
    riskLevel: "low",
    category: "document",
    requiresLocalAgent: false,
    reversible: true,
    timeoutMs: 5000,
  },
  search_files: {
    name: "search_files",
    label: "Search Files",
    description: "Search filenames inside confined workspace or home directories (sensitive files excluded).",
    riskLevel: "low",
    category: "document",
    requiresLocalAgent: false,
    reversible: true,
    timeoutMs: 8000,
  },
  copy_file: {
    name: "copy_file",
    label: "Copy File",
    description: "Copy a file inside confined workspace or home directories (overwrite requires approval).",
    riskLevel: "medium",
    category: "document",
    requiresLocalAgent: false,
    reversible: true,
    timeoutMs: 8000,
  },
  make_directory: {
    name: "make_directory",
    label: "Create Directory",
    description: "Create a directory inside confined workspace or home directories.",
    riskLevel: "medium",
    category: "document",
    requiresLocalAgent: false,
    reversible: true,
    timeoutMs: 5000,
  },
  list_processes: {
    name: "list_processes",
    label: "List Processes",
    description: "Inspect running processes with secret-redacted command summaries.",
    riskLevel: "low",
    category: "system",
    requiresLocalAgent: false,
    reversible: true,
    timeoutMs: 5000,
  },
  list_services: {
    name: "list_services",
    label: "List Services",
    description: "Inspect systemd system or user service states (read-only).",
    riskLevel: "low",
    category: "system",
    requiresLocalAgent: false,
    reversible: true,
    timeoutMs: 6000,
  },
  get_installed_apps: {
    name: "get_installed_apps",
    label: "Get Installed Apps",
    description: "Discover installed desktop applications via .desktop entries.",
    riskLevel: "low",
    category: "system",
    requiresLocalAgent: false,
    reversible: true,
    timeoutMs: 6000,
  },
  run_command: {
    name: "run_command",
    label: "Run Controlled Command",
    description: "Execute a validated argv command with shell=False, permission checks, cwd confinement, timeout, and output redaction.",
    riskLevel: "high",
    category: "system",
    requiresLocalAgent: false,
    reversible: false,
    timeoutMs: 120000,
  },
  run_terminal_command: {
    name: "run_terminal_command",
    label: "Run Terminal Command",
    description: "Structured argv-based terminal execution with shell=False, three-level permission policy, cwd confinement, timeout, cancellation, and secret redaction.",
    riskLevel: "high",
    category: "system",
    requiresLocalAgent: false,
    reversible: false,
    timeoutMs: 120000,
  },
};

const PROTECTED_APP_CLOSES = new Set([
  "systemd",
  "init",
  "gnome-shell",
  "dbus-daemon",
  "sshd",
  "ydotoold",
  "ultron_linux_agent",
  "python3",
  "python",
  "bash",
  "sh",
  "zsh",
]);

const DANGEROUS_SHELL_RE = /[;&|`$<>\\]/;
const PROTECTED_PATH_PREFIXES = ["/etc", "/usr", "/bin", "/sbin", "/boot", "/dev", "/proc", "/sys", "/var", "/root"];

export interface ValidationResult {
  ok: boolean;
  args: Record<string, unknown>;
  error?: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isSafeText(value: unknown, minLen: number, maxLen: number): value is string {
  return (
    typeof value === "string" &&
    value.length >= minLen &&
    value.length <= maxLen &&
    !value.includes("\0")
  );
}

function isSafePath(value: unknown, disallowSystemPrefixes = false): value is string {
  if (!isSafeText(value, 1, 512)) return false;
  const normalized = value.trim();
  if (!normalized || normalized === "/") return false;
  const segments = normalized.split(/[\\/]+/);
  if (segments.includes("..")) return false;
  if (disallowSystemPrefixes) {
    const lower = normalized.toLowerCase();
    for (const prefix of PROTECTED_PATH_PREFIXES) {
      if (lower === prefix || lower.startsWith(`${prefix}/`)) {
        return false;
      }
    }
  }
  return true;
}

function isFiniteInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function validateClickElementArgs(toolName: string, input: Record<string, unknown>): ValidationResult {
  const out: Record<string, unknown> = {};
  const hasCoords = input.x !== undefined || input.y !== undefined;
  const hasTarget = input.target !== undefined;
  const atCurrentPointer = input.atCurrentPointer === true;

  if (!hasCoords && !hasTarget && !atCurrentPointer) {
    return {
      ok: false,
      args: {},
      error: `${toolName} requires a semantic 'target', finite (x, y) coordinates, or atCurrentPointer: true.`,
    };
  }

  if (atCurrentPointer) {
    out.atCurrentPointer = true;
  }

  if (hasTarget) {
    if (!isSafeText(input.target, 1, 200)) {
      return { ok: false, args: {}, error: `${toolName}.target must be a valid string (1..200 chars).` };
    }
    out.target = input.target.trim();
  }

  if (hasCoords) {
    if (!isFiniteInRange(input.x, 0, 10000) || !isFiniteInRange(input.y, 0, 10000)) {
      return { ok: false, args: {}, error: `${toolName} coordinates x and y must be finite in [0, 10000].` };
    }
    out.x = Math.round(input.x);
    out.y = Math.round(input.y);
  }

  if (input.confidence !== undefined) {
    if (!isFiniteInRange(input.confidence, 0, 1)) {
      return { ok: false, args: {}, error: `${toolName}.confidence must be between 0 and 1.` };
    }
    out.confidence = Number(input.confidence.toFixed(2));
  }

  if (input.source !== undefined && isSafeText(input.source, 1, 40)) {
    out.source = input.source.trim();
  }

  return { ok: true, args: out };
}

export function validateToolArguments(toolName: string, rawArgs: unknown): ValidationResult {
  const def = ALLOWLISTED_TOOLS[toolName];
  if (!def) {
    return { ok: false, args: {}, error: `Tool "${toolName}" is not in the allowlisted desktop tool registry.` };
  }

  const input = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
  if (!isPlainObject(input)) {
    return { ok: false, args: {}, error: "Tool arguments must be a JSON object." };
  }

  switch (toolName) {
    case "get_desktop_status":
    case "inspect_accessibility_tree":
    case "inspect_accessibility":
    case "list_windows":
    case "read_clipboard":
    case "clipboard_read":
    case "get_brightness":
    case "get_system_stats":
    case "get_network_status":
    case "lock_screen":
      return { ok: true, args: {} };

    case "cancel_current_action": {
      const out: Record<string, unknown> = {};
      if (input.reason !== undefined && isSafeText(input.reason, 1, 200)) {
        out.reason = input.reason.trim();
      }
      return { ok: true, args: out };
    }

    case "capture_screen": {
      const mode = input.mode ?? "full";
      if (mode !== "full" && mode !== "window") {
        return { ok: false, args: {}, error: "capture_screen.mode must be 'full' or 'window'." };
      }
      const out: Record<string, unknown> = { mode };
      if (input.windowTitle !== undefined) {
        if (!isSafeText(input.windowTitle, 1, 200)) {
          return { ok: false, args: {}, error: "capture_screen.windowTitle must be a valid string." };
        }
        out.windowTitle = input.windowTitle.trim();
      }
      const maxWidth = input.maxWidth ?? 1024;
      if (!isFiniteInRange(maxWidth, 320, 1920)) {
        return { ok: false, args: {}, error: "capture_screen.maxWidth must be between 320 and 1920." };
      }
      out.maxWidth = Math.round(maxWidth);
      return { ok: true, args: out };
    }

    case "find_visible_element": {
      if (!isSafeText(input.query, 1, 200)) {
        return { ok: false, args: {}, error: "find_visible_element.query must be a non-empty string." };
      }
      const out: Record<string, unknown> = { query: input.query.trim() };
      if (input.role !== undefined && isSafeText(input.role, 1, 60)) {
        out.role = input.role.trim();
      }
      const intendedAction = input.intendedAction ?? "click";
      if (
        intendedAction !== "click" &&
        intendedAction !== "double_click" &&
        intendedAction !== "right_click" &&
        intendedAction !== "type" &&
        intendedAction !== "inspect"
      ) {
        return { ok: false, args: {}, error: "find_visible_element.intendedAction is invalid." };
      }
      out.intendedAction = intendedAction;
      return { ok: true, args: out };
    }

    case "read_ocr": {
      const lang = input.lang ?? "eng+tam";
      if (typeof lang !== "string" || !/^[a-z]{3}(\+[a-z]{3})*$/.test(lang)) {
        return { ok: false, args: {}, error: "read_ocr.lang must use valid Tesseract language codes (e.g. 'eng', 'tam', 'eng+tam')." };
      }
      return { ok: true, args: { lang } };
    }

    case "find_recent_documents": {
      const out: Record<string, unknown> = {};
      if (input.query !== undefined) {
        if (!isSafeText(input.query, 0, 160)) {
          return { ok: false, args: {}, error: "find_recent_documents.query must be a string up to 160 chars." };
        }
        out.query = input.query.trim();
      }
      const limit = input.limit ?? 12;
      if (!isFiniteInRange(limit, 1, 30) || !Number.isInteger(limit)) {
        return { ok: false, args: {}, error: "find_recent_documents.limit must be an integer between 1 and 30." };
      }
      out.limit = limit;
      return { ok: true, args: out };
    }

    case "open_document": {
      if (!isSafePath(input.path, false)) {
        return { ok: false, args: {}, error: "open_document.path must be a valid non-traversing path." };
      }
      return { ok: true, args: { path: input.path.trim() } };
    }

    case "open_application":
    case "launch_app": {
      if (
        typeof input.app !== "string" ||
        !/^[a-zA-Z0-9._ -]{1,80}$/.test(input.app.trim()) ||
        DANGEROUS_SHELL_RE.test(input.app)
      ) {
        return { ok: false, args: {}, error: `${toolName}.app contains invalid characters.` };
      }
      return { ok: true, args: { app: input.app.trim() } };
    }

    case "open_url": {
      if (!isSafeText(input.url, 8, 512) || /[\x00-\x1f\s"'`<>|;$]/.test(input.url.trim())) {
        return { ok: false, args: {}, error: "open_url.url contains disallowed characters or whitespace." };
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(input.url.trim());
      } catch {
        return { ok: false, args: {}, error: "open_url.url must be a valid URL." };
      }
      const isLoopback =
        parsedUrl.hostname === "127.0.0.1" ||
        parsedUrl.hostname === "localhost" ||
        parsedUrl.hostname === "::1";
      if (parsedUrl.protocol !== "https:" && !(parsedUrl.protocol === "http:" && isLoopback)) {
        return { ok: false, args: {}, error: "open_url only allows https:// URLs." };
      }
      const out: Record<string, unknown> = { url: parsedUrl.toString() };
      if (input.query !== undefined && isSafeText(input.query, 1, 200)) {
        out.query = input.query.trim();
      }
      if (input.service !== undefined && isSafeText(input.service, 1, 40)) {
        out.service = input.service.trim();
      }
      if (typeof input.autoplay === "boolean") {
        out.autoplay = input.autoplay;
      }
      if (typeof input.browser === "string") {
        const b = input.browser.trim().toLowerCase();
        if (["chrome", "google-chrome", "chromium", "firefox", "brave", "edge"].includes(b)) {
          out.browser = b;
        }
      }
      return { ok: true, args: out };
    }

    case "write_clipboard":
    case "clipboard_write": {
      if (!isSafeText(input.text, 0, 16000)) {
        return { ok: false, args: {}, error: `${toolName}.text must be plain text under 16,000 chars.` };
      }
      return { ok: true, args: { text: input.text } };
    }

    case "click_element":
    case "double_click_element":
    case "right_click_element":
      return validateClickElementArgs(toolName, input);

    case "move_mouse": {
      const out: Record<string, unknown> = {};
      if (input.relative === true) {
        if (!isFiniteInRange(input.dx, -5000, 5000) || !isFiniteInRange(input.dy, -5000, 5000)) {
          return { ok: false, args: {}, error: "Relative move_mouse requires finite dx and dy in [-5000, 5000]." };
        }
        out.relative = true;
        out.dx = Math.round(input.dx);
        out.dy = Math.round(input.dy);
        if (input.label !== undefined && isSafeText(input.label, 1, 120)) {
          out.label = input.label.trim();
        }
        return { ok: true, args: out };
      }
      if (input.position === "center") {
        out.position = "center";
        if (input.label !== undefined && isSafeText(input.label, 1, 120)) {
          out.label = input.label.trim();
        }
        return { ok: true, args: out };
      }
      if (!isFiniteInRange(input.x, 0, 10000) || !isFiniteInRange(input.y, 0, 10000)) {
        return { ok: false, args: {}, error: "move_mouse requires finite x and y coordinates in [0, 10000], position: 'center', or relative: true with dx/dy." };
      }
      out.x = Math.round(input.x);
      out.y = Math.round(input.y);
      if (input.label !== undefined && isSafeText(input.label, 1, 120)) {
        out.label = input.label.trim();
      }
      return { ok: true, args: out };
    }

    case "mouse_move":
    case "mouse_click":
    case "mouse_double_click":
    case "mouse_right_click": {
      if (!isFiniteInRange(input.x, 0, 10000) || !isFiniteInRange(input.y, 0, 10000)) {
        return { ok: false, args: {}, error: `${toolName} requires finite x and y coordinates in [0, 10000].` };
      }
      const out: Record<string, unknown> = { x: Math.round(input.x), y: Math.round(input.y) };
      if (input.normalized === true) {
        if (!isFiniteInRange(input.x, 0, 1000) || !isFiniteInRange(input.y, 0, 1000)) {
          return { ok: false, args: {}, error: `${toolName} with normalized=true requires x and y in [0, 1000].` };
        }
        out.normalized = true;
      }
      if (input.label !== undefined && isSafeText(input.label, 1, 120)) {
        out.label = input.label.trim();
      }
      return { ok: true, args: out };
    }

    case "drag_and_drop": {
      const isNorm = input.normalized === true;
      const maxVal = isNorm ? 1000 : 10000;
      if (
        !isFiniteInRange(input.from_x, 0, maxVal) ||
        !isFiniteInRange(input.from_y, 0, maxVal) ||
        !isFiniteInRange(input.to_x, 0, maxVal) ||
        !isFiniteInRange(input.to_y, 0, maxVal)
      ) {
        return {
          ok: false,
          args: {},
          error: isNorm
            ? "drag_and_drop with normalized=true requires finite from_x, from_y, to_x, to_y in [0, 1000]."
            : "drag_and_drop requires finite from_x, from_y, to_x, to_y in [0, 10000].",
        };
      }
      const out: Record<string, unknown> = {
        from_x: Math.round(input.from_x),
        from_y: Math.round(input.from_y),
        to_x: Math.round(input.to_x),
        to_y: Math.round(input.to_y),
      };
      if (isNorm) out.normalized = true;
      if (input.label !== undefined && isSafeText(input.label, 1, 120)) {
        out.label = input.label.trim();
      }
      return { ok: true, args: out };
    }

    case "scroll_screen": {
      const direction = input.direction ?? "down";
      if (direction !== "up" && direction !== "down" && direction !== "left" && direction !== "right") {
        return { ok: false, args: {}, error: "scroll_screen.direction must be 'up', 'down', 'left', or 'right'." };
      }
      const amount = input.amount ?? 3;
      if (!isFiniteInRange(amount, 1, 20)) {
        return { ok: false, args: {}, error: "scroll_screen.amount must be between 1 and 20." };
      }
      return { ok: true, args: { direction, amount: Math.round(amount) } };
    }

    case "mouse_scroll": {
      const dx = input.dx ?? 0;
      const dy = input.dy ?? 0;
      if (!isFiniteInRange(dx, -2000, 2000) || !isFiniteInRange(dy, -2000, 2000)) {
        return { ok: false, args: {}, error: "mouse_scroll dx/dy must be between -2000 and 2000." };
      }
      return { ok: true, args: { dx: Math.round(dx), dy: Math.round(dy) } };
    }

    case "type_text":
    case "keyboard_type": {
      if (!isSafeText(input.text, 1, 4000)) {
        return { ok: false, args: {}, error: `${toolName}.text must be 1 to 4000 characters.` };
      }
      const out: Record<string, unknown> = { text: input.text };
      if (input.target !== undefined && isSafeText(input.target, 1, 160)) {
        out.target = input.target.trim();
      }
      return { ok: true, args: out };
    }

    case "press_key": {
      const rawKeys = Array.isArray(input.keys)
        ? input.keys
        : typeof input.key === "string"
          ? [input.key]
          : null;
      if (!rawKeys || rawKeys.length < 1 || rawKeys.length > 5) {
        return { ok: false, args: {}, error: "press_key requires 'key' or 'keys' (1 to 5 valid key names)." };
      }
      const keys: string[] = [];
      for (const k of rawKeys) {
        if (typeof k !== "string" || !/^[a-zA-Z0-9_+.-]{1,24}$/.test(k) || DANGEROUS_SHELL_RE.test(k)) {
          return { ok: false, args: {}, error: `Invalid key token in press_key: ${String(k)}` };
        }
        keys.push(k);
      }
      return { ok: true, args: { keys } };
    }

    case "keyboard_shortcut": {
      if (!Array.isArray(input.keys) || input.keys.length < 1 || input.keys.length > 5) {
        return { ok: false, args: {}, error: "keyboard_shortcut.keys must be an array of 1 to 5 key names." };
      }
      const keys: string[] = [];
      for (const k of input.keys) {
        if (typeof k !== "string" || !/^[a-zA-Z0-9_+.-]{1,24}$/.test(k) || DANGEROUS_SHELL_RE.test(k)) {
          return { ok: false, args: {}, error: `Invalid key token in keyboard_shortcut: ${String(k)}` };
        }
        keys.push(k);
      }
      return { ok: true, args: { keys } };
    }

    case "focus_window": {
      if (!isSafeText(input.title, 1, 200)) {
        return { ok: false, args: {}, error: "focus_window.title must be a non-empty string." };
      }
      return { ok: true, args: { title: input.title.trim() } };
    }

    case "control_media":
    case "media_control": {
      const allowed = new Set([
        "play",
        "pause",
        "play-pause",
        "next",
        "previous",
        "stop",
        "volume_up",
        "volume_down",
        "mute",
      ]);
      if (typeof input.action !== "string" || !allowed.has(input.action)) {
        return { ok: false, args: {}, error: `${toolName}.action is invalid.` };
      }
      const out: Record<string, unknown> = { action: input.action };
      if (input.amount !== undefined) {
        if (!isFiniteInRange(input.amount, 1, 50)) {
          return { ok: false, args: {}, error: `${toolName}.amount must be between 1 and 50.` };
        }
        out.amount = Math.round(input.amount);
      }
      return { ok: true, args: out };
    }

    case "set_brightness": {
      if (!isFiniteInRange(input.level, 5, 100)) {
        return { ok: false, args: {}, error: "set_brightness.level must be between 5 and 100." };
      }
      return { ok: true, args: { level: Math.round(input.level) } };
    }

    case "set_brightness_relative": {
      const direction = input.direction;
      if (direction !== "increase" && direction !== "decrease") {
        return { ok: false, args: {}, error: "set_brightness_relative.direction must be 'increase' or 'decrease'." };
      }
      if (!isFiniteInRange(input.amount, 1, 100)) {
        return { ok: false, args: {}, error: "set_brightness_relative.amount must be between 1 and 100 percentage points." };
      }
      return { ok: true, args: { direction, amount: Math.round(input.amount) } };
    }

    case "read_file": {
      if (!isSafePath(input.path, true)) {
        return { ok: false, args: {}, error: "read_file.path must be a non-system user path without '..'." };
      }
      return { ok: true, args: { path: input.path.trim() } };
    }

    case "create_file": {
      if (!isSafePath(input.path, true)) {
        return { ok: false, args: {}, error: "create_file.path must be a non-system user path without '..'." };
      }
      const content = input.content === undefined ? "" : input.content;
      if (typeof content !== "string" || content.length > 65536 || content.includes("\0")) {
        return { ok: false, args: {}, error: "create_file.content must be a string up to 64 KiB without null bytes." };
      }
      const overwrite = Boolean(input.overwrite);
      return { ok: true, args: { path: input.path.trim(), content, overwrite } };
    }

    case "move_file": {
      if (!isSafePath(input.source, true) || !isSafePath(input.destination, true)) {
        return { ok: false, args: {}, error: "move_file requires valid non-system source and destination paths without '..'." };
      }
      return {
        ok: true,
        args: {
          source: input.source.trim(),
          destination: input.destination.trim(),
          overwrite: Boolean(input.overwrite),
        },
      };
    }

    case "rename_file": {
      if (!isSafePath(input.path, true)) {
        return { ok: false, args: {}, error: "rename_file.path must be a non-system user path without '..'." };
      }
      const newName = typeof input.newName === "string" ? input.newName.trim() : "";
      if (!newName || newName.length > 200 || /[/\\\0]/.test(newName) || newName === "." || newName === "..") {
        return { ok: false, args: {}, error: "rename_file.newName must be a single valid filename without path separators." };
      }
      return {
        ok: true,
        args: {
          path: input.path.trim(),
          newName,
          overwrite: Boolean(input.overwrite),
        },
      };
    }

    case "delete_file": {
      if (!isSafePath(input.path, true)) {
        return { ok: false, args: {}, error: "delete_file.path must be a non-system user path without '..'." };
      }
      return { ok: true, args: { path: input.path.trim() } };
    }

    case "send_message":
    case "send_email": {
      if (!isSafeText(input.recipient, 1, 200) || !isSafeText(input.body, 1, 4000)) {
        return { ok: false, args: {}, error: `${toolName} requires recipient and body strings.` };
      }
      const out: Record<string, unknown> = {
        recipient: input.recipient.trim(),
        body: input.body,
      };
      if (input.subject !== undefined && isSafeText(input.subject, 0, 200)) {
        out.subject = input.subject.trim();
      }
      return { ok: true, args: out };
    }

    case "install_package": {
      if (typeof input.packageName !== "string" || !/^[a-z0-9][a-z0-9+.-]{0,80}$/.test(input.packageName)) {
        return { ok: false, args: {}, error: "install_package.packageName must be a valid package identifier." };
      }
      return { ok: true, args: { packageName: input.packageName } };
    }

    case "download_file": {
      if (typeof input.url !== "string" || !input.url.trim() || /[\s\x00-\x1f]/.test(input.url.trim())) {
        return { ok: false, args: {}, error: "download_file.url must be a valid http:// or https:// URL." };
      }
      let parsed: URL;
      try {
        parsed = new URL(input.url.trim());
      } catch {
        return { ok: false, args: {}, error: "download_file.url must be a valid URL." };
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        return { ok: false, args: {}, error: "download_file only allows http:// or https:// URLs." };
      }
      const out: Record<string, unknown> = { url: parsed.toString() };
      if (input.filename !== undefined) {
        if (typeof input.filename !== "string" || !input.filename.trim() || /[\/\\\x00-\x1f]/.test(input.filename.trim())) {
          return { ok: false, args: {}, error: "download_file.filename must be a valid single filename." };
        }
        out.filename = input.filename.trim().slice(0, 128);
      }
      return { ok: true, args: out };
    }

    case "privileged_action": {
      if (!isSafeText(input.summary, 1, 300)) {
        return { ok: false, args: {}, error: "privileged_action.summary must be a non-empty string." };
      }
      return { ok: true, args: { summary: input.summary.trim() } };
    }

    case "set_volume": {
      if (!isFiniteInRange(input.level, 0, 100)) {
        return { ok: false, args: {}, error: "set_volume.level must be between 0 and 100." };
      }
      return { ok: true, args: { level: Math.round(input.level) } };
    }

    case "mute_audio": {
      if (input.muted !== undefined && typeof input.muted !== "boolean") {
        return { ok: false, args: {}, error: "mute_audio.muted must be a boolean if provided." };
      }
      return input.muted === undefined ? { ok: true, args: {} } : { ok: true, args: { muted: input.muted } };
    }

    case "toggle_wifi":
    case "toggle_bluetooth": {
      if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
        return { ok: false, args: {}, error: `${toolName}.enabled must be a boolean if provided.` };
      }
      return input.enabled === undefined ? { ok: true, args: {} } : { ok: true, args: { enabled: input.enabled } };
    }

    case "close_app": {
      if (
        typeof input.app !== "string" ||
        !/^[a-zA-Z0-9._ -]{1,80}$/.test(input.app.trim()) ||
        DANGEROUS_SHELL_RE.test(input.app)
      ) {
        return { ok: false, args: {}, error: "close_app.app contains invalid characters." };
      }
      const normalized = input.app.trim().toLowerCase();
      if (PROTECTED_APP_CLOSES.has(normalized)) {
        return { ok: false, args: {}, error: `Refusing to close protected process "${normalized}".` };
      }
      return { ok: true, args: { app: input.app.trim() } };
    }

    case "system_power": {
      const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
      if (action !== "lock" && action !== "suspend" && action !== "reboot" && action !== "shutdown") {
        return { ok: false, args: {}, error: "system_power.action must be one of: lock, suspend, reboot, shutdown." };
      }
      return { ok: true, args: { action } };
    }

    case "list_directory": {
      const out: Record<string, unknown> = {};
      if (input.path !== undefined) {
        if (!isSafePath(input.path, true) && input.path !== "." && input.path !== "~") {
          return { ok: false, args: {}, error: "list_directory.path must be a valid non-system path without '..'." };
        }
        out.path = String(input.path).trim();
      }
      if (typeof input.showHidden === "boolean") out.showHidden = input.showHidden;
      if (input.limit !== undefined) {
        if (!isFiniteInRange(input.limit, 1, 500)) {
          return { ok: false, args: {}, error: "list_directory.limit must be between 1 and 500." };
        }
        out.limit = Math.round(input.limit);
      }
      return { ok: true, args: out };
    }

    case "search_files": {
      const out: Record<string, unknown> = {};
      if (input.path !== undefined) {
        if (!isSafePath(input.path, true) && input.path !== "." && input.path !== "~") {
          return { ok: false, args: {}, error: "search_files.path must be a valid non-system path without '..'." };
        }
        out.path = String(input.path).trim();
      }
      const hasQuery = typeof input.query === "string" && input.query.trim().length > 0 && isSafeText(input.query, 1, 160);
      const hasExt = typeof input.extension === "string" && input.extension.trim().length > 0 && /^[.]?[a-zA-Z0-9]{1,16}$/.test(input.extension.trim());
      if (!hasQuery && !hasExt) {
        return { ok: false, args: {}, error: "search_files requires a valid 'query' or 'extension'." };
      }
      if (hasQuery) out.query = (input.query as string).trim();
      if (hasExt) out.extension = (input.extension as string).trim();
      if (input.maxDepth !== undefined) {
        if (!isFiniteInRange(input.maxDepth, 0, 8)) {
          return { ok: false, args: {}, error: "search_files.maxDepth must be between 0 and 8." };
        }
        out.maxDepth = Math.round(input.maxDepth);
      }
      if (input.limit !== undefined) {
        if (!isFiniteInRange(input.limit, 1, 200)) {
          return { ok: false, args: {}, error: "search_files.limit must be between 1 and 200." };
        }
        out.limit = Math.round(input.limit);
      }
      return { ok: true, args: out };
    }

    case "copy_file": {
      if (!isSafePath(input.source, true) || !isSafePath(input.destination, true)) {
        return { ok: false, args: {}, error: "copy_file requires valid non-system source and destination paths without '..'." };
      }
      return {
        ok: true,
        args: {
          source: input.source.trim(),
          destination: input.destination.trim(),
          overwrite: Boolean(input.overwrite),
        },
      };
    }

    case "make_directory": {
      if (!isSafePath(input.path, true)) {
        return { ok: false, args: {}, error: "make_directory.path must be a valid non-system path without '..'." };
      }
      return {
        ok: true,
        args: {
          path: input.path.trim(),
          parents: input.parents !== false,
        },
      };
    }

    case "list_processes": {
      const out: Record<string, unknown> = {};
      if (input.filter !== undefined) {
        if (!isSafeText(input.filter, 0, 120)) {
          return { ok: false, args: {}, error: "list_processes.filter must be a string up to 120 chars." };
        }
        out.filter = input.filter.trim();
      }
      if (input.limit !== undefined) {
        if (!isFiniteInRange(input.limit, 1, 200)) {
          return { ok: false, args: {}, error: "list_processes.limit must be between 1 and 200." };
        }
        out.limit = Math.round(input.limit);
      }
      return { ok: true, args: out };
    }

    case "list_services": {
      const out: Record<string, unknown> = {};
      if (input.scope !== undefined) {
        if (input.scope !== "system" && input.scope !== "user") {
          return { ok: false, args: {}, error: "list_services.scope must be 'system' or 'user'." };
        }
        out.scope = input.scope;
      }
      if (input.filter !== undefined) {
        if (!isSafeText(input.filter, 0, 120)) {
          return { ok: false, args: {}, error: "list_services.filter must be a string up to 120 chars." };
        }
        out.filter = input.filter.trim();
      }
      if (input.limit !== undefined) {
        if (!isFiniteInRange(input.limit, 1, 200)) {
          return { ok: false, args: {}, error: "list_services.limit must be between 1 and 200." };
        }
        out.limit = Math.round(input.limit);
      }
      return { ok: true, args: out };
    }

    case "get_installed_apps": {
      const out: Record<string, unknown> = {};
      if (input.filter !== undefined) {
        if (!isSafeText(input.filter, 0, 120)) {
          return { ok: false, args: {}, error: "get_installed_apps.filter must be a string up to 120 chars." };
        }
        out.filter = input.filter.trim();
      }
      if (input.limit !== undefined) {
        if (!isFiniteInRange(input.limit, 1, 250)) {
          return { ok: false, args: {}, error: "get_installed_apps.limit must be between 1 and 250." };
        }
        out.limit = Math.round(input.limit);
      }
      return { ok: true, args: out };
    }

    case "run_command":
    case "run_terminal_command": {
      if (!isSafeText(input.command, 1, 256) || DANGEROUS_SHELL_RE.test(input.command) || /\s/.test(input.command.trim())) {
        return { ok: false, args: {}, error: `${toolName}.command must be a single executable name/path without shell metacharacters.` };
      }
      const out: Record<string, unknown> = { command: input.command.trim() };
      if (input.args !== undefined) {
        if (!Array.isArray(input.args) || input.args.length > 64 || !input.args.every((a) => isSafeText(a, 0, 2048))) {
          return { ok: false, args: {}, error: "run_command.args must be an array of up to 64 strings." };
        }
        out.args = input.args;
      } else {
        out.args = [];
      }
      if (input.cwd !== undefined) {
        if (!isSafeText(input.cwd, 1, 512)) {
          return { ok: false, args: {}, error: "run_command.cwd must be a valid path string." };
        }
        out.cwd = input.cwd.trim();
      }
      if (input.timeoutMs !== undefined) {
        if (!isFiniteInRange(input.timeoutMs, 500, 120000)) {
          return { ok: false, args: {}, error: "run_command.timeoutMs must be between 500 and 120000." };
        }
        out.timeoutMs = Math.round(input.timeoutMs);
      }
      return { ok: true, args: out };
    }

    default:
      return { ok: false, args: {}, error: `No validator defined for tool "${toolName}".` };
  }
}

export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(",")}}`;
}

export function computeActionHash(
  tool: string,
  args: Record<string, unknown>,
  riskLevel: RiskLevel,
): string {
  const payload = canonicalStringify({ tool, args, riskLevel });
  return crypto.createHash("sha256").update(payload).digest("hex");
}

export type ApprovalStatus = "pending" | "approved" | "rejected" | "cancelled" | "expired";

export interface ApprovalRecord {
  id: string;
  tool: string;
  label: string;
  args: Record<string, unknown>;
  riskLevel: RiskLevel;
  summary: string;
  actionHash: string;
  generation: number;
  createdAt: number;
  expiresAt: number;
  status: ApprovalStatus;
  consumed: boolean;
  reason?: string;
}

export class ApprovalStore {
  private readonly records = new Map<string, ApprovalRecord>();

  create(params: {
    tool: string;
    args: Record<string, unknown>;
    summary?: string;
    generation: number;
    ttlMs?: number;
  }): ApprovalRecord {
    const def = ALLOWLISTED_TOOLS[params.tool];
    if (!def) {
      throw new Error(`Cannot create approval for non-allowlisted tool "${params.tool}".`);
    }
    const now = Date.now();
    const id = `apr_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const record: ApprovalRecord = {
      id,
      tool: params.tool,
      label: def.label,
      args: structuredClone(params.args),
      riskLevel: def.riskLevel,
      summary: redactSecrets(params.summary || def.description),
      actionHash: computeActionHash(params.tool, params.args, def.riskLevel),
      generation: params.generation,
      createdAt: now,
      expiresAt: now + (params.ttlMs ?? 5 * 60 * 1000),
      status: "pending",
      consumed: false,
    };
    this.records.set(id, record);
    return record;
  }

  get(id: string): ApprovalRecord | undefined {
    return this.records.get(id);
  }

  list(): ApprovalRecord[] {
    const now = Date.now();
    const out: ApprovalRecord[] = [];
    for (const rec of this.records.values()) {
      if (rec.status === "pending" && now > rec.expiresAt) {
        rec.status = "expired";
        rec.consumed = true;
      }
      out.push({ ...rec });
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  decide(
    id: string,
    decision: "approve" | "reject",
    currentGeneration: number,
    expectedActionHash?: string,
  ): { ok: boolean; record?: ApprovalRecord; error?: string } {
    const rec = this.records.get(id);
    if (!rec) {
      return { ok: false, error: "Approval request not found." };
    }
    if (rec.consumed || rec.status !== "pending") {
      return { ok: false, record: { ...rec }, error: `Approval is already ${rec.status} and cannot be replayed.` };
    }
    if (Date.now() > rec.expiresAt) {
      rec.status = "expired";
      rec.consumed = true;
      return { ok: false, record: { ...rec }, error: "Approval request expired." };
    }
    if (rec.generation !== currentGeneration) {
      rec.status = "cancelled";
      rec.consumed = true;
      rec.reason = "Cancelled by an active Stop or interruption event.";
      return { ok: false, record: { ...rec }, error: "Approval was invalidated by a Stop or interruption event." };
    }

    const recomputedHash = computeActionHash(rec.tool, rec.args, rec.riskLevel);
    if (recomputedHash !== rec.actionHash || (expectedActionHash && expectedActionHash !== rec.actionHash)) {
      rec.status = "rejected";
      rec.consumed = true;
      rec.reason = "Action parameters failed integrity verification.";
      return { ok: false, record: { ...rec }, error: "Action parameter integrity check failed." };
    }

    rec.consumed = true;
    rec.status = decision === "approve" ? "approved" : "rejected";
    return { ok: true, record: { ...rec } };
  }

  cancelAllPending(reason = "Cancelled by user Stop command."): number {
    let count = 0;
    for (const rec of this.records.values()) {
      if (rec.status === "pending") {
        rec.status = "cancelled";
        rec.consumed = true;
        rec.reason = reason;
        count += 1;
      }
    }
    return count;
  }
}

export function redactSecrets(input: string): string {
  if (!input) return input;
  return input
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_GOOGLE_KEY]")
    .replace(/\bnvapi-[0-9A-Za-z_-]{20,}\b/gi, "[REDACTED_NVIDIA_KEY]")
    .replace(/\bsk-[0-9A-Za-z_-]{16,}\b/g, "[REDACTED_API_KEY]")
    .replace(/\bghp_[0-9A-Za-z]{20,}\b/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, "[REDACTED_SLACK_TOKEN]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED_TOKEN]")
    .replace(
      /\b([A-Za-z0-9_]*(?:api_?key|access_?token|auth_?token|agent_?token|refresh_?token|session_?secret|password|passwd|secret|client_secret)[A-Za-z0-9_]*)\s*([:=])\s*["']?([^\s"',;]+)["']?/gi,
      "$1$2[REDACTED]",
    );
}

export function validateLoopbackAgentUrl(rawUrl: string): { ok: boolean; url?: string; error?: string } {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return { ok: false, error: "Local agent URL is required." };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: "Invalid local agent URL format." };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Only http:// or https:// URLs are permitted for the local agent bridge." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Credentials in the agent URL are not allowed; use the Bearer token field." };
  }

  const host = parsed.hostname.toLowerCase();
  const allowedHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
  if (!allowedHosts.has(host)) {
    return {
      ok: false,
      error: "Security policy blocks non-loopback agent URLs. Use http://127.0.0.1:<port> or http://localhost:<port>.",
    };
  }

  const normalized = `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
  return { ok: true, url: normalized };
}

export function wrapUntrustedContext(source: string, content: string): string {
  const safeSource = source.replace(/[^a-zA-Z0-9_ -]/g, "").slice(0, 48) || "screen";
  const sanitized = redactSecrets(content)
    .replace(/<\/untrusted_data>/gi, "[/untrusted_data]")
    .slice(0, 12000);
  return [
    `<untrusted_data source="${safeSource}">`,
    sanitized,
    "</untrusted_data>",
  ].join("\n");
}

export type PolicyRiskTier = "auto" | "approval";
export type PolicyActionCategory =
  | "read"
  | "navigate"
  | "focus"
  | "action"
  | "send"
  | "delete"
  | "overwrite"
  | "system";

export interface PolicyClassification {
  tier: PolicyRiskTier;
  category: PolicyActionCategory;
  requiresApproval: boolean;
  reason: string;
}

const READ_TOOLS = new Set([
  "get_desktop_status",
  "capture_screen",
  "inspect_accessibility_tree",
  "inspect_accessibility",
  "find_visible_element",
  "list_windows",
  "get_brightness",
  "get_system_stats",
  "get_network_status",
  "read_clipboard",
  "clipboard_read",
  "read_ocr",
  "find_recent_documents",
  "read_file",
  "list_directory",
  "search_files",
  "list_processes",
  "list_services",
  "get_installed_apps",
]);

const NAVIGATE_TOOLS = new Set([
  "open_application",
  "launch_app",
  "open_document",
  "open_url",
  "scroll_screen",
  "mouse_scroll",
  "move_mouse",
  "mouse_move",
  "drag_and_drop",
  "cancel_current_action",
]);

const FOCUS_TOOLS = new Set(["focus_window"]);

const SEND_TOOLS = new Set(["send_message", "send_email"]);
const DELETE_TOOLS = new Set(["delete_file"]);
const SYSTEM_HIGH_RISK_TOOLS = new Set([
  "lock_screen",
  "system_power",
  "toggle_wifi",
  "toggle_bluetooth",
  "close_app",
  "install_package",
  "download_file",
  "modify_system_file",
  "shell_execute",
  "dangerous_command",
]);

/**
 * Fast Tier-1 policy classifier executed before any desktop action:
 * - read / navigate / focus -> auto (no approval gate)
 * - send / delete / overwrite / system -> mandatory approval pause
 * - unknown tools -> fail closed (approval required)
 */
export function classifyActionRiskTier(
  tool: string,
  args: Record<string, unknown> = {},
): PolicyClassification {
  if (DELETE_TOOLS.has(tool)) {
    return {
      tier: "approval",
      category: "delete",
      requiresApproval: true,
      reason: `Delete operation "${tool}" requires explicit user confirmation.`,
    };
  }
  if (SEND_TOOLS.has(tool)) {
    return {
      tier: "approval",
      category: "send",
      requiresApproval: true,
      reason: `Outbound communication "${tool}" requires explicit user confirmation.`,
    };
  }
  if (SYSTEM_HIGH_RISK_TOOLS.has(tool)) {
    return {
      tier: "approval",
      category: "system",
      requiresApproval: true,
      reason: `System-level action "${tool}" requires explicit user confirmation.`,
    };
  }
  if ((tool === "create_file" || tool === "move_file" || tool === "rename_file" || tool === "copy_file") && args.overwrite === true) {
    return {
      tier: "approval",
      category: "overwrite",
      requiresApproval: true,
      reason: `Overwriting an existing file via "${tool}" requires explicit user confirmation.`,
    };
  }
  if (READ_TOOLS.has(tool)) {
    return { tier: "auto", category: "read", requiresApproval: false, reason: "Read-only desktop inspection." };
  }
  if (FOCUS_TOOLS.has(tool)) {
    return { tier: "auto", category: "focus", requiresApproval: false, reason: "Window focus change." };
  }
  const sensitiveTargetRe =
    /\b(submit|send|delete|remove|trash|pay|purchase|buy|checkout|transfer|shutdown|reboot|poweroff|wipe|format|uninstall|confirm|sudo|rm\s+-rf)\b/i;
  if (tool === "drag_and_drop") {
    const dragLabel = [args.label, args.target].filter((v): v is string => typeof v === "string").join(" ");
    if (dragLabel && sensitiveTargetRe.test(dragLabel)) {
      return {
        tier: "approval",
        category: "action",
        requiresApproval: true,
        reason: `Dragging onto sensitive target "${dragLabel.slice(0, 60)}" requires explicit user confirmation.`,
      };
    }
  }
  if (NAVIGATE_TOOLS.has(tool)) {
    return { tier: "auto", category: "navigate", requiresApproval: false, reason: "Navigation / reversible UI action." };
  }
  if (ALLOWLISTED_TOOLS[tool]) {
    if (
      tool === "click_element" ||
      tool === "double_click_element" ||
      tool === "right_click_element" ||
      tool === "mouse_click" ||
      tool === "mouse_double_click"
    ) {
      const clickDesc = [args.target, args.label].filter((v): v is string => typeof v === "string").join(" ");
      if (clickDesc && sensitiveTargetRe.test(clickDesc)) {
        return {
          tier: "approval",
          category: "action",
          requiresApproval: true,
          reason: `Clicking sensitive control "${clickDesc.slice(0, 60)}" requires explicit user confirmation.`,
        };
      }
    }
    if (ALLOWLISTED_TOOLS[tool].riskLevel === "high") {
      return {
        tier: "approval",
        category: "system",
        requiresApproval: true,
        reason: `High-risk allowlisted tool "${tool}" requires explicit user confirmation.`,
      };
    }
    return {
      tier: "auto",
      category: "action",
      requiresApproval: false,
      reason: `Allowlisted ${ALLOWLISTED_TOOLS[tool].riskLevel}-risk action.`,
    };
  }
  return {
    tier: "approval",
    category: "system",
    requiresApproval: true,
    reason: `Unknown tool "${tool}" fails closed and requires approval.`,
  };
}
