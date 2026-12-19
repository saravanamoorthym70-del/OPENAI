import { ALLOWLISTED_TOOLS, validateToolArguments } from "./safety.ts";

export type ExecutionStage =
  | "command_received"
  | "command_understood"
  | "connecting_to_desktop"
  | "executing_action"
  | "verifying_result"
  | "completed"
  | "failed"
  | "permission_required"
  | "local_agent_disconnected";

export interface ParsedDesktopStep {
  tool: string;
  args: Record<string, unknown>;
  intentSummary: string;
  requiresConfirmation: boolean;
  validationError?: string;
}

export interface ParsedDesktopVoiceCommand {
  tool: string;
  args: Record<string, unknown>;
  intentSummary: string;
  requiresConfirmation: boolean;
  validationError?: string;
  /** Optional multi-step sequence for compound commands like "Open the browser and search for Python". */
  steps?: ParsedDesktopStep[];
}

const APP_ALIASES: Record<string, string> = {
  browser: "firefox",
  "web browser": "firefox",
  firefox: "firefox",
  chrome: "google-chrome",
  "google chrome": "google-chrome",
  chromium: "chromium",
  terminal: "gnome-terminal",
  console: "gnome-terminal",
  files: "nautilus",
  "file manager": "nautilus",
  calculator: "gnome-calculator",
  settings: "gnome-control-center",
  "system settings": "gnome-control-center",
  "vs code": "code",
  vscode: "code",
  "visual studio code": "code",
  editor: "gedit",
  "text editor": "gedit",
  gedit: "gedit",
  libreoffice: "libreoffice",
  writer: "libreoffice",
  spotify: "spotify",
  vlc: "vlc",
};

function makeParsed(
  tool: string,
  rawArgs: Record<string, unknown>,
  intentSummary: string,
  forceConfirm?: boolean,
): ParsedDesktopVoiceCommand {
  const def = ALLOWLISTED_TOOLS[tool];
  const validation = validateToolArguments(tool, rawArgs);
  const requiresConfirmation =
    forceConfirm !== undefined ? forceConfirm : def?.riskLevel === "high";

  if (!validation.ok) {
    return {
      tool,
      args: rawArgs,
      intentSummary,
      requiresConfirmation,
      validationError: validation.error,
    };
  }

  return {
    tool,
    args: validation.args,
    intentSummary,
    requiresConfirmation,
  };
}

function parseShortcutTokens(raw: string): string[] | null {
  const normalized = raw
    .toLowerCase()
    .replace(/\bcontrol\b/g, "ctrl")
    .replace(/\bcommand\b|\bsuper\b|\bmeta\b/g, "Super")
    .replace(/\benter\b/g, "Return")
    .replace(/\besc\b|\bescape\b/g, "Escape")
    .replace(/\bspacebar\b|\bspace\b/g, "space")
    .replace(/\bplus\b|\band\b/g, "+")
    .replace(/\s*\+\s*/g, "+")
    .trim();

  const parts = normalized
    .split(/[+\s]+/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((token) => {
      if (token === "ctrl") return "Ctrl";
      if (token === "alt") return "Alt";
      if (token === "shift") return "Shift";
      if (token === "super") return "Super";
      if (token === "return") return "Return";
      if (token === "escape") return "Escape";
      if (token === "tab") return "Tab";
      if (token === "backspace") return "BackSpace";
      if (token === "delete") return "Delete";
      return token;
    });

  if (parts.length < 1 || parts.length > 5) return null;
  return parts;
}

/**
 * Converts natural-language voice or text system commands (English, Tanglish, Tamil)
 * into a structured, validated allowlisted Linux desktop tool call.
 * Returns null for ordinary conversational queries that are not desktop operations.
 */
export function parseDesktopVoiceCommand(rawInput: string): ParsedDesktopVoiceCommand | null {
  const text = rawInput.trim().replace(/[.?!]+$/, "").trim();
  if (!text) return null;
  const lower = text.toLowerCase();

  // 1. Relative Brightness: "increase brightness by 10%", "decrease brightness 15%", "dim the screen", "brightness konjam athigam pannunga"
  const mentionsBrightness = /\b(brightness|backlight|screen\s+light|display\s+light)\b/i.test(lower) || /வெளிச்சம்/.test(text);
  const relativeUp = /\b(increase|raise|turn\s+up|boost|brighter|brighten|up|higher|athigam|jaasthi|ethi)\b/i.test(lower) || /அதிக|கூட்டு/.test(text);
  const relativeDown = /\b(decrease|lower|reduce|turn\s+down|dim|dimmer|darker|down|kammi|kurai)\b/i.test(lower) || /குறை/.test(text);

  if (mentionsBrightness || /\b(dim|brighten)\s+(?:the\s+|my\s+)?(?:screen|display)\b/i.test(lower)) {
    // Query current brightness
    if (/\b(what\s+is|check|current|get|show|tell\s+me)\b/i.test(lower) && !relativeUp && !relativeDown) {
      return makeParsed("get_brightness", {}, "Read current Linux display brightness");
    }

    // Explicit relative change (e.g. "increase brightness by 10%", "decrease brightness 20")
    if (relativeUp || relativeDown) {
      const direction = relativeUp ? "increase" : "decrease";
      const numMatch = lower.match(/(?:by\s+)?(-?\d+(?:\.\d+)?)\s*(?:%|percent|percentage\s+points?)?/);
      // Check if user said "increase brightness to 80%" -> absolute target!
      const toMatch = lower.match(/\bto\s+(-?\d+(?:\.\d+)?)\s*%?/);
      if (toMatch && !/\bby\b/i.test(lower)) {
        const level = Number(toMatch[1]);
        return makeParsed(
          "set_brightness",
          { level },
          `Set display brightness to ${level}%`,
        );
      }
      const amount = numMatch ? Number(numMatch[1]) : 10;
      return makeParsed(
        "set_brightness_relative",
        { direction, amount },
        `${direction === "increase" ? "Increase" : "Decrease"} display brightness by ${amount} percentage points`,
      );
    }

    // Absolute brightness: "set brightness to 75%", "brightness 60%"
    const absMatch = lower.match(/(?:to|at|=|\bbrightness\b)\s*(-?\d+(?:\.\d+)?)\s*%?/);
    if (absMatch) {
      const level = Number(absMatch[1]);
      return makeParsed("set_brightness", { level }, `Set display brightness to ${level}%`);
    }
  }

  // 2. Lock Screen (high-risk -> always requires explicit confirmation)
  if (
    /\b(lock\s+(?:the\s+|my\s+)?(?:screen|computer|laptop|desktop|session|pc)|screen\s+lock)\b/i.test(lower) ||
    /ஸ்கிரீன்\s*லாக்/.test(text)
  ) {
    return makeParsed("lock_screen", {}, "Lock the Linux desktop session", true);
  }

  // 3. Volume Control (increase/decrease/mute)
  if (/\b(volume|audio|sound)\b/i.test(lower) || /\b(mute|unmute)\b/i.test(lower)) {
    if (/\b(mute|unmute|silence\s+audio)\b/i.test(lower)) {
      return makeParsed("control_media", { action: "mute" }, "Toggle desktop audio mute");
    }
    const volUp = /\b(increase|raise|turn\s+up|up|higher|louder|boost|athigam)\b/i.test(lower);
    const volDown = /\b(decrease|lower|reduce|turn\s+down|down|quieter|softer|kammi)\b/i.test(lower);
    if (volUp || volDown) {
      const action = volUp ? "volume_up" : "volume_down";
      const amtMatch = lower.match(/(?:by\s+)?(\d{1,2})\s*%?/);
      const amount = amtMatch ? Number(amtMatch[1]) : 5;
      return makeParsed(
        "control_media",
        { action, amount },
        `${volUp ? "Increase" : "Decrease"} system volume by ${amount}%`,
      );
    }
  }

  // 4. Media Playback Control
  if (/\b(play\s*\/?\s*pause|toggle\s+(?:music|media|playback))\b/i.test(lower)) {
    return makeParsed("control_media", { action: "play-pause" }, "Toggle media play/pause");
  }
  if (/\b(pause)\s+(?:the\s+)?(?:music|media|song|video|audio|playback)\b/i.test(lower) || /^pause\s+media$/i.test(lower)) {
    return makeParsed("control_media", { action: "pause" }, "Pause desktop media playback");
  }
  if (/\b(play|resume)\s+(?:the\s+)?(?:music|media|song|video|audio|playback)\b/i.test(lower)) {
    return makeParsed("control_media", { action: "play" }, "Play desktop media");
  }
  if (/\b(next)\s+(?:song|track|video|media)\b/i.test(lower)) {
    return makeParsed("control_media", { action: "next" }, "Skip to next media track");
  }
  if (/\b(previous|prev|last)\s+(?:song|track|video|media)\b/i.test(lower)) {
    return makeParsed("control_media", { action: "previous" }, "Go to previous media track");
  }
  if (/\bstop\s+(?:the\s+)?(?:music|media|song|playback)\b/i.test(lower)) {
    return makeParsed("control_media", { action: "stop" }, "Stop desktop media playback");
  }

  // 5. Copy / Paste / Clipboard
  const copyExplicit = text.match(/^(?:please\s+)?copy\s+(?:text\s+)?["']?(.+?)["']?\s+(?:to\s+(?:the\s+)?clipboard)$/i)
    || text.match(/^(?:please\s+)?copy\s+["'](.+)["']$/i);
  if (copyExplicit?.[1]) {
    const clipText = copyExplicit[1].trim();
    return makeParsed("write_clipboard", { text: clipText }, `Copy text to Linux clipboard (${clipText.length} chars)`);
  }
  if (/\b(read|show|what(?:'s|\s+is)\s+(?:in|on))\s+(?:the\s+|my\s+)?clipboard\b/i.test(lower)) {
    return makeParsed("read_clipboard", {}, "Read Linux desktop clipboard");
  }
  if (/^(?:please\s+)?copy(?:\s+(?:this|that|selection))?$/i.test(lower)) {
    return makeParsed("press_key", { keys: ["Ctrl", "c"] }, "Copy selection (Ctrl+C)");
  }
  if (/^(?:please\s+)?paste(?:\s+(?:clipboard|text|here|it))?$/i.test(lower)) {
    return makeParsed("press_key", { keys: ["Ctrl", "v"] }, "Paste from clipboard (Ctrl+V)");
  }

  // 6. Scrolling
  const scrollMatch = lower.match(/\bscroll\s+(up|down|left|right)(?:\s+(?:by\s+)?(\d{1,2}))?/);
  if (scrollMatch) {
    const direction = scrollMatch[1];
    const amount = scrollMatch[2] ? Number(scrollMatch[2]) : 3;
    return makeParsed("scroll_screen", { direction, amount }, `Scroll ${direction} (${amount} steps)`);
  }

  // 7. Keyboard Shortcuts & Key Presses
  const pressMatch = text.match(/^(?:please\s+)?(?:press|hit|send\s+shortcut|shortcut)\s+(.+)$/i);
  if (pressMatch?.[1]) {
    const keys = parseShortcutTokens(pressMatch[1]);
    if (keys) {
      return makeParsed("press_key", { keys }, `Send keyboard shortcut ${keys.join("+")}`);
    }
  }
  if (/^(?:please\s+)?save(?:\s+(?:this|the)\s+(?:file|document))?$/i.test(lower)) {
    return makeParsed("press_key", { keys: ["Ctrl", "s"] }, "Save active file (Ctrl+S)");
  }
  if (/^(?:please\s+)?undo$/i.test(lower)) {
    return makeParsed("press_key", { keys: ["Ctrl", "z"] }, "Undo last action (Ctrl+Z)");
  }
  if (/^(?:please\s+)?switch\s+window$/i.test(lower)) {
    return makeParsed("press_key", { keys: ["Alt", "Tab"] }, "Switch active desktop window (Alt+Tab)");
  }

  // 7b. Mouse Movement (EN / Tamil / Tanglish): absolute, center, and relative
  if (
    /\b(?:move|put|place)\s+(?:the\s+|my\s+)?(?:mouse|cursor|pointer)\s+(?:to\s+)?(?:the\s+)?(?:center|middle)(?:\s+of\s+(?:the\s+)?screen)?\b/i.test(lower) ||
    /\bmouse\s+(?:ah|a|ai)?\s*(?:center|middle)\s*(?:ku|la)?\s*(?:move|vakk|vai)\s*(?:pannu|pannunga)?\b/i.test(lower) ||
    /மவுஸை?\s*(?:நடுவில்|மையத்தில்)\s*நகர்த்து/.test(text)
  ) {
    return makeParsed("move_mouse", { position: "center", label: "screen center" }, "Move mouse pointer to center of screen");
  }
  const relMoveMatch = lower.match(/\b(?:move|nudge|shift)\s+(?:the\s+|my\s+)?(?:mouse|cursor|pointer)\s+(left|right|up|down)(?:\s+(?:by\s+)?(\d{1,4})\s*(?:px|pixels?)?)?\b/);
  if (relMoveMatch) {
    const dir = relMoveMatch[1];
    const dist = relMoveMatch[2] ? Math.min(2000, Math.max(1, Number(relMoveMatch[2]))) : 80;
    const dx = dir === "right" ? dist : dir === "left" ? -dist : 0;
    const dy = dir === "down" ? dist : dir === "up" ? -dist : 0;
    return makeParsed("move_mouse", { relative: true, dx, dy, label: `${dir} ${dist}px` }, `Move mouse pointer ${dir} by ${dist}px`);
  }
  const moveCoords = lower.match(/\b(?:move|put|place)\s+(?:the\s+|my\s+)?(?:mouse|cursor|pointer)\s+to\s+\(?(\d{1,5})\s*[,x\s]\s*(\d{1,5})\)?\b/);
  if (moveCoords) {
    const x = Number(moveCoords[1]);
    const y = Number(moveCoords[2]);
    return makeParsed("move_mouse", { x, y }, `Move mouse pointer to (${x}, ${y})`);
  }

  // 7c. Keyboard Typing: "Type Hello World", "Type ULTRON REAL DESKTOP TEST."
  const typeMatch = text.match(/^(?:please\s+)?(?:type|write|enter\s+text)\s+(.+)$/i);
  if (typeMatch?.[1]) {
    let typed = typeMatch[1].trim();
    if ((typed.startsWith('"') && typed.endsWith('"')) || (typed.startsWith("'") && typed.endsWith("'"))) {
      typed = typed.slice(1, -1);
    }
    if (typed.length > 0) {
      return makeParsed("type_text", { text: typed }, `Type "${typed}" into the focused window`);
    }
  }

  // 8. Mouse Clicks (EN / Tamil / Tanglish)
  if (
    /இங்க[ேை]?\s*கிளிக்\s*(?:செய்|பண்ணு|பண்ணுங்க)?/.test(text) ||
    /\binga\s+click\s*(?:pannu|pannunga)?\b/i.test(lower)
  ) {
    return makeParsed("click_element", { atCurrentPointer: true, target: "current pointer" }, "Left-click at current pointer position");
  }
  const doubleClickMatch = text.match(/^(?:please\s+)?double[\s-]+click\s+(?:on\s+)?(?:the\s+)?(.+)$/i);
  if (doubleClickMatch?.[1]) {
    const target = doubleClickMatch[1].trim();
    if (/^(?:here|now|current\s+(?:position|location|spot))$/i.test(target)) {
      return makeParsed("double_click_element", { atCurrentPointer: true, target: "current pointer" }, "Double-click at current pointer position");
    }
    return makeParsed("double_click_element", { target }, `Double-click "${target}"`);
  }
  const rightClickMatch = text.match(/^(?:please\s+)?right[\s-]+click\s+(?:on\s+)?(?:the\s+)?(.+)$/i);
  if (rightClickMatch?.[1]) {
    const target = rightClickMatch[1].trim();
    if (/^(?:here|now|current\s+(?:position|location|spot))$/i.test(target)) {
      return makeParsed("right_click_element", { atCurrentPointer: true, target: "current pointer" }, "Right-click at current pointer position");
    }
    return makeParsed("right_click_element", { target }, `Right-click "${target}"`);
  }
  const clickMatch = text.match(/^(?:please\s+)?(?:left[\s-]+)?click(?:\s+(?:on\s+)?(?:the\s+)?(.+))?$/i);
  if (clickMatch) {
    const target = (clickMatch[1] || "here").trim();
    if (/^(?:here|now|mouse|current\s+(?:position|location|spot))$/i.test(target)) {
      return makeParsed("click_element", { atCurrentPointer: true, target: "current pointer" }, "Left-click at current pointer position");
    }
    return makeParsed("click_element", { target }, `Click "${target}"`);
  }

  // 8b. Multi-step Browser Search: "Open the browser and search for Python"
  const browserSearchMatch = text.match(/^(?:please\s+)?(?:open|launch)\s+(?:the\s+)?(?:web\s+)?(browser|firefox|chrome|google\s+chrome|chromium)\s+and\s+search(?:\s+for)?\s+["']?(.+?)["']?$/i);
  if (browserSearchMatch?.[1] && browserSearchMatch?.[2]) {
    const rawBrowser = browserSearchMatch[1].trim().toLowerCase();
    const browserApp = APP_ALIASES[rawBrowser] || "firefox";
    const query = browserSearchMatch[2].trim();
    const step1 = makeParsed("open_application", { app: browserApp }, `Open ${browserApp}`);
    const step2 = makeParsed("press_key", { keys: ["Ctrl", "l"] }, "Focus browser address bar (Ctrl+L)");
    const step3 = makeParsed("type_text", { text: query }, `Type search query "${query}"`);
    const step4 = makeParsed("press_key", { keys: ["Return"] }, "Submit search (Enter)");
    return {
      tool: step1.tool,
      args: step1.args,
      intentSummary: `Open ${browserApp} and search for "${query}"`,
      requiresConfirmation: false,
      validationError: step1.validationError || step2.validationError || step3.validationError || step4.validationError,
      steps: [step1, step2, step3, step4],
    };
  }

  // 9. Open Document / Find Recent Documents
  const openDocPath = text.match(/^(?:please\s+)?open\s+(?:the\s+)?(?:document|file)\s+["']?(.+?)["']?$/i);
  if (openDocPath?.[1]) {
    const rawTarget = openDocPath[1].trim();
    if (rawTarget.includes("/") || rawTarget.includes(".") || rawTarget.startsWith("~")) {
      return makeParsed("open_document", { path: rawTarget }, `Open document "${rawTarget}"`);
    }
    return makeParsed("find_recent_documents", { query: rawTarget, limit: 8 }, `Search recent documents matching "${rawTarget}"`);
  }
  const findDocMatch = text.match(/^(?:please\s+)?(?:find|list|show)\s+(?:my\s+)?recent\s+(?:documents|files)(?:\s+(?:(?:named|matching|for)\s+)?(.+))?$/i);
  if (findDocMatch) {
    const query = (findDocMatch[1] || "").trim();
    return makeParsed("find_recent_documents", { query, limit: 10 }, `List recent documents${query ? ` matching "${query}"` : ""}`);
  }

  // 10. Open Applications (Tamil / Tanglish / English)
  if (/பயர்பாக்ஸ்\s*திற/.test(text)) {
    return makeParsed("open_application", { app: "firefox" }, 'Launch Linux application "firefox"');
  }
  if (/குரோம்\s*திற/.test(text)) {
    return makeParsed("open_application", { app: "google-chrome" }, 'Launch Linux application "google-chrome"');
  }
  if (/டெர்மினல்\s*திற/.test(text)) {
    return makeParsed("open_application", { app: "gnome-terminal" }, 'Launch Linux application "gnome-terminal"');
  }
  const tanglishOpenMatch = text.match(/^(?:please\s+)?([a-zA-Z0-9 ._-]{2,32}?)\s+(?:open|start)\s+(?:pannu|pannunga|seinga|sei)$/i);
  if (tanglishOpenMatch?.[1]) {
    const rawApp = tanglishOpenMatch[1].trim().toLowerCase();
    const mapped = APP_ALIASES[rawApp];
    if (mapped) {
      return makeParsed("open_application", { app: mapped }, `Launch Linux application "${mapped}"`);
    }
    if (/^[a-z0-9][a-z0-9._-]{1,32}$/.test(rawApp)) {
      return makeParsed("open_application", { app: rawApp }, `Launch Linux application "${rawApp}"`);
    }
  }
  const openAppMatch = text.match(/^(?:please\s+)?(?:open|launch|start)\s+(?:the\s+)?(?:app(?:lication)?\s+)?(.+)$/i);
  if (openAppMatch?.[1]) {
    const rawApp = openAppMatch[1].trim().toLowerCase();
    // Avoid hijacking SPA navigation or conversational phrases like "open chat" / "open settings page"
    if (
      rawApp === "chat" ||
      rawApp === "dashboard" ||
      rawApp === "companion" ||
      rawApp === "agents" ||
      rawApp === "data sources" ||
      rawApp.endsWith(" page")
    ) {
      return null;
    }
    const mapped = APP_ALIASES[rawApp];
    if (mapped) {
      return makeParsed("open_application", { app: mapped }, `Launch Linux application "${mapped}"`);
    }
    // Single safe identifier like "open gimp" or "launch alacritty"
    if (/^[a-z0-9][a-z0-9._-]{1,32}$/.test(rawApp)) {
      return makeParsed("open_application", { app: rawApp }, `Launch Linux application "${rawApp}"`);
    }
  }

  return null;
}
