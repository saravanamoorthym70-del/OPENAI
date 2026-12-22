import {
  ALLOWLISTED_TOOLS,
  classifyActionRiskTier,
  validateToolArguments,
  type PolicyActionCategory,
  type PolicyRiskTier,
} from "./safety.ts";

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
  riskTier?: PolicyRiskTier;
  riskCategory?: PolicyActionCategory;
  riskReason?: string;
  validationError?: string;
}

export interface ParsedDesktopVoiceCommand {
  tool: string;
  args: Record<string, unknown>;
  intentSummary: string;
  requiresConfirmation: boolean;
  riskTier?: PolicyRiskTier;
  riskCategory?: PolicyActionCategory;
  riskReason?: string;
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
  const effectiveArgs = validation.ok ? validation.args : rawArgs;
  const policy = classifyActionRiskTier(tool, effectiveArgs);
  const requiresConfirmation =
    Boolean(forceConfirm) || policy.requiresApproval || def?.riskLevel === "high";

  if (!validation.ok) {
    return {
      tool,
      args: rawArgs,
      intentSummary,
      requiresConfirmation,
      riskTier: policy.tier,
      riskCategory: policy.category,
      riskReason: policy.reason,
      validationError: validation.error,
    };
  }

  return {
    tool,
    args: validation.args,
    intentSummary,
    requiresConfirmation,
    riskTier: requiresConfirmation ? "approval" : policy.tier,
    riskCategory: policy.category,
    riskReason: policy.reason,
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

  // 2. Lock Screen & System Power (high-risk -> always requires explicit confirmation)
  if (
    /\b(lock\s+(?:the\s+|my\s+)?(?:screen|computer|laptop|desktop|session|pc)|screen\s+lock)\b/i.test(lower) ||
    /ஸ்கிரீன்\s*லாக்/.test(text)
  ) {
    return makeParsed("lock_screen", {}, "Lock the Linux desktop session", true);
  }
  if (/^(?:please\s+)?(?:power\s+lock|system\s+power\s+lock)$/i.test(lower)) {
    return makeParsed("system_power", { action: "lock" }, "Lock desktop session (system power)", true);
  }
  if (
    /\b(suspend|sleep)\s+(?:the\s+|my\s+)?(?:laptop|computer|system|pc|desktop|machine)\b/i.test(lower) ||
    /^(?:please\s+)?(?:suspend|sleep\s+now)$/i.test(lower) ||
    /\b(?:laptop|system|pc)\s+suspend\s+(?:pannu|pannunga)\b/i.test(lower) ||
    /சஸ்பெண்ட்\s*(?:செய்|பண்ணு)/.test(text)
  ) {
    return makeParsed("system_power", { action: "suspend" }, "Suspend the Linux host", true);
  }
  if (
    /\b(reboot|restart)\s+(?:the\s+|my\s+)?(?:laptop|computer|system|pc|desktop|machine)\b/i.test(lower) ||
    /^(?:please\s+)?(?:reboot|restart\s+now)$/i.test(lower) ||
    /\b(?:laptop|system|pc)?\s*(?:reboot|restart)\s+(?:pannu|pannunga)\b/i.test(lower) ||
    /(?:ரீபூட்|ரீஸ்டார்ட்)\s*(?:செய்|பண்ணு)/.test(text)
  ) {
    return makeParsed("system_power", { action: "reboot" }, "Reboot the Linux host", true);
  }
  if (
    /\b(shut\s*down|power\s*off)\s+(?:the\s+|my\s+)?(?:laptop|computer|system|pc|desktop|machine)\b/i.test(lower) ||
    /^(?:please\s+)?(?:shut\s*down|power\s*off)(?:\s+now)?$/i.test(lower) ||
    /\b(?:laptop|system|pc)?\s*(?:shut\s*down|power\s*off)\s+(?:pannu|pannunga)\b/i.test(lower) ||
    /(?:ஷட்டவுன்|ஆஃப்\s*செய்)/.test(text)
  ) {
    return makeParsed("system_power", { action: "shutdown" }, "Shut down the Linux host", true);
  }

  // 2b. System Stats (CPU, RAM, disk, battery, thermal -> riskTier: auto)
  if (
    /\b(?:battery\s+(?:level|percent|percentage|status|usage|evalo|evlo|evvalavu)|check\s+battery|how\s+much\s+battery)\b/i.test(lower) ||
    /\b(?:system\s+stats?|cpu\s+(?:and\s+)?(?:ram|memory|battery|disk|temp|temperature|load|usage)|(?:check|show|get|what(?:'s|\s+is))\s+(?:my\s+|the\s+)?(?:cpu|ram|memory|disk|battery|temperature|thermal)(?:\s+(?:and|&)\s+(?:cpu|ram|memory|disk|battery|temperature|thermal))*\s*(?:usage|load|level|status|space|stats?|percent(?:age)?)?)\b/i.test(lower) ||
    /\b(?:memory\s+usage|disk\s+(?:space|usage)|thermal\s+stats?)\b/i.test(lower) ||
    /\b(?:system\s+stats?|battery|cpu|ram)\s+(?:sollu|sollunga|kaatu|check\s+pannu)\b/i.test(lower) ||
    /பேட்டரி\s*(?:எவ்வளவு|நிலை|சதவீதம்)/.test(text) ||
    /(?:சிஸ்டம்|கணினி)\s*(?:நிலை|ஸ்டாட்ஸ்)/.test(text)
  ) {
    return makeParsed("get_system_stats", {}, "Read Linux CPU, RAM, disk, battery, and thermal stats");
  }

  // 2c. Network Status & Wi-Fi / Bluetooth Radio Controls
  if (
    /\b(?:network|wi-?fi|bluetooth)\s+(?:status|check|state|details)\b/i.test(lower) ||
    /\b(?:check|show|get)\s+(?:my\s+|the\s+)?(?:network|wi-?fi|internet\s+connection|bluetooth)\b/i.test(lower) ||
    /\b(?:wi-?fi|bluetooth|network)\s+(?:on\s+irukka|status\s+sollu|epdi\s+irukku)\b/i.test(lower) ||
    /(?:நெட்வொர்க்|வைஃபை|ப்ளூடூத்)\s*(?:நிலை|ஸ்டேட்டஸ்)/.test(text)
  ) {
    return makeParsed("get_network_status", {}, "Read Linux Wi-Fi, Bluetooth, and network status");
  }
  if (/\b(?:wi-?fi|wifi)\b/i.test(lower) || /வைஃபை/.test(text)) {
    const turnOff =
      /\b(?:off|disable|disconnect|stop)\b/i.test(lower) || /ஆஃப்|நிறுத்து/.test(text);
    const turnOn =
      /\b(?:on|enable|connect|start)\b/i.test(lower) || /ஆன்|இயக்கு/.test(text);
    if (/\btoggle\b/i.test(lower)) {
      return makeParsed("toggle_wifi", {}, "Toggle Linux Wi-Fi radio", true);
    }
    if (turnOff && !turnOn) {
      return makeParsed("toggle_wifi", { enabled: false }, "Turn off Linux Wi-Fi radio", true);
    }
    if (turnOn && !turnOff) {
      return makeParsed("toggle_wifi", { enabled: true }, "Turn on Linux Wi-Fi radio", true);
    }
  }
  if (/\bbluetooth\b/i.test(lower) || /ப்ளூடூத்/.test(text)) {
    const turnOff =
      /\b(?:off|disable|disconnect|stop)\b/i.test(lower) || /ஆஃப்|நிறுத்து/.test(text);
    const turnOn =
      /\b(?:on|enable|connect|start)\b/i.test(lower) || /ஆன்|இயக்கு/.test(text);
    if (/\btoggle\b/i.test(lower)) {
      return makeParsed("toggle_bluetooth", {}, "Toggle Linux Bluetooth radio", true);
    }
    if (turnOff && !turnOn) {
      return makeParsed("toggle_bluetooth", { enabled: false }, "Turn off Linux Bluetooth radio", true);
    }
    if (turnOn && !turnOff) {
      return makeParsed("toggle_bluetooth", { enabled: true }, "Turn on Linux Bluetooth radio", true);
    }
  }

  // 3. Volume & Audio Mute Control
  if (
    /\b(volume|audio|sound)\b/i.test(lower) ||
    /\b(mute|unmute)\b/i.test(lower) ||
    /சத்தம்|ஒலி/.test(text)
  ) {
    if (/\b(?:unmute|mute\s+off)\b/i.test(lower) || /ஒலி\s*இயக்கு/.test(text)) {
      return makeParsed("mute_audio", { muted: false }, "Unmute desktop audio");
    }
    if (/^(?:please\s+)?mute\s+audio$/i.test(lower)) {
      return makeParsed("control_media", { action: "mute" }, "Toggle desktop audio mute");
    }
    if (
      /\b(?:mute\s+(?:the\s+)?(?:system\s+)?(?:sound|volume)|(?:sound|volume|audio)\s+mute\s+(?:pannu|pannunga))\b/i.test(lower) ||
      /^(?:please\s+)?mute$/i.test(lower) ||
      /ஒலி\s*நிறுத்து/.test(text)
    ) {
      return makeParsed("mute_audio", { muted: true }, "Mute desktop audio");
    }
    if (/\b(mute|silence\s+audio)\b/i.test(lower)) {
      return makeParsed("control_media", { action: "mute" }, "Toggle desktop audio mute");
    }
    const volUp =
      /\b(increase|raise|turn\s+up|up|higher|louder|boost|athigam|jaasthi|koottu)\b/i.test(lower) ||
      /கூட்டு|அதிக/.test(text);
    const volDown =
      /\b(decrease|lower|reduce|turn\s+down|down|quieter|softer|kammi|kurai)\b/i.test(lower) ||
      /குறை/.test(text);
    // Relative change unless explicitly phrased as "to <pct>"
    const toTarget = lower.match(/\bto\s+(-?\d+(?:\.\d+)?)\s*%?/);
    if (toTarget && !/\bby\b/i.test(lower)) {
      const level = Number(toTarget[1]);
      return makeParsed("set_volume", { level }, `Set system volume to ${level}%`);
    }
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
    // Absolute volume: "volume 50", "set volume 70%", "sound 40 vai", "சத்தம் 50"
    const absVolMatch =
      lower.match(/(?:\b(?:volume|audio|sound)\b)\s*(?:to|at|=)?\s*(-?\d+(?:\.\d+)?)\s*%?/i) ||
      text.match(/(?:சத்தம்|ஒலி)\s*(-?\d+(?:\.\d+)?)\s*%?/);
    if (absVolMatch?.[1]) {
      const level = Number(absVolMatch[1]);
      return makeParsed("set_volume", { level }, `Set system volume to ${level}%`);
    }
  }

  // 3b. YouTube Play / Search / Open (EN / Tanglish)
  const makeYouTubeAction = (rawQuery: string, verbLabel: string): ParsedDesktopVoiceCommand => {
    const cleanQuery = rawQuery.trim().replace(/^["']|["']$/g, "").trim();
    const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(cleanQuery)}`;
    return makeParsed(
      "open_url",
      { url, query: cleanQuery, service: "youtube" },
      `${verbLabel} "${cleanQuery}" on YouTube`,
    );
  };

  const ytPlayMatch = text.match(
    /^(?:please\s+)?(?:play|stream|put\s+on|listen\s+to)\s+(?:the\s+)?(.+?)\s+(?:in|on)\s+youtube(?:\s+(?:for\s+me|now|please))?$/i,
  );
  if (ytPlayMatch?.[1]?.trim()) {
    return makeYouTubeAction(ytPlayMatch[1], "Open YouTube to play");
  }

  const ytOpenAndDoMatch = text.match(
    /^(?:please\s+)?(?:open|launch|go\s+to)\s+youtube(?:\s+and)?\s+(?:search(?:\s+for)?|find|look\s+up|play)\s+(.+?)(?:\s+(?:in|on)\s+youtube)?(?:\s+please)?$/i,
  );
  if (ytOpenAndDoMatch?.[1]?.trim()) {
    return makeYouTubeAction(ytOpenAndDoMatch[1], "Open YouTube and play/search");
  }

  const ytSearchMatch = text.match(
    /^(?:please\s+)?(?:search(?:\s+for)?|find|look\s+up)\s+(.+?)\s+(?:in|on)\s+youtube(?:\s+please)?$/i,
  );
  if (ytSearchMatch?.[1]?.trim()) {
    return makeYouTubeAction(ytSearchMatch[1], "Search YouTube for");
  }

  const ytTanglishMatch = text.match(
    /^(?:please\s+)?youtube[\s-]*(?:la|il)\s+(.+?)\s+(?:play\s+pannu|play\s+pannunga|podu|podunga|search\s+pannu|thedu)$/i,
  );
  if (ytTanglishMatch?.[1]?.trim()) {
    return makeYouTubeAction(ytTanglishMatch[1], "Open YouTube to play");
  }

  if (/^(?:please\s+)?(?:open|launch|start|go\s+to)\s+youtube$/i.test(lower)) {
    return makeParsed(
      "open_url",
      { url: "https://www.youtube.com", service: "youtube" },
      "Open YouTube in default browser",
    );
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

  // 7a. Wayland / X11 Window Listing & Focus (EN / Tamil / Tanglish -> riskTier: auto)
  if (
    /^(?:please\s+)?(?:list|show|what\s+are(?:\s+the)?)\s+(?:all\s+)?(?:open\s+)?windows(?:\s+open)?$/i.test(lower) ||
    /^what\s+windows\s+are\s+open$/i.test(lower) ||
    /^(?:please\s+)?(?:open\s+)?windows?\s*(?:list\s+)?(?:kaatu|kaatunga|sollu|sollunga)$/i.test(lower) ||
    /^enna\s+windows?\s+open\s+(?:irukku|aa\s+irukku)$/i.test(lower) ||
    /(?:திறந்த\s*)?(?:விண்டோக்கள்|விண்டோ)\s*(?:பட்டியல்|காட்டு)/.test(text)
  ) {
    return makeParsed("list_windows", {}, "List currently open desktop windows");
  }

  const tamilFocusMatch = text.match(
    /^["']?(.+?)["']?\s*(?:விண்டோவுக்கு|விண்டோவை)?\s*(?:மாற்று|மாற்றுங்கள்|போக்கஸ்\s*செய்|கவனம்\s*செலுத்து)$/,
  );
  if (tamilFocusMatch?.[1]?.trim()) {
    const title = tamilFocusMatch[1].trim();
    return makeParsed("focus_window", { title }, `Focus desktop window matching "${title}"`);
  }

  const tanglishFocusMatch =
    text.match(
      /^(?:please\s+)?["']?(.+?)["']?(?:-|\s)+(?:ku|ukku|kku)\s+(?:maathu|maathunga|switch\s+pannu|switch\s+pannunga|po|ponga)(?:\s+window)?$/i,
    ) ||
    text.match(/^(?:please\s+)?["']?(.+?)["']?\s+(?:window\s+)?focus\s+(?:pannu|pannunga|sei|seinga)$/i);
  if (
    tanglishFocusMatch?.[1]?.trim() &&
    !/\b(?:mouse|cursor|pointer|center|middle)\b/i.test(tanglishFocusMatch[1])
  ) {
    const title = tanglishFocusMatch[1].trim();
    return makeParsed("focus_window", { title }, `Focus desktop window matching "${title}"`);
  }

  const enFocusMatch = text.match(
    /^(?:please\s+)?(?:focus(?:\s+on)?|switch\s+(?:window\s+)?to|bring\s+(?:up|forward)|go\s+to(?:\s+the)?|activate)\s+(?:the\s+)?(?:app(?:lication)?\s+|window\s+)?["']?(.+?)["']?(?:\s+window)?$/i,
  );
  if (
    enFocusMatch?.[1]?.trim() &&
    !/\b(?:mouse|cursor|pointer|clipboard|address\s+bar)\b/i.test(enFocusMatch[1])
  ) {
    const title = enFocusMatch[1].trim();
    return makeParsed("focus_window", { title }, `Focus desktop window matching "${title}"`);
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

  // 9. File Operations ($HOME-confined): delete (approval), read, create, move, rename
  const tamilDeleteMatch = text.match(/^(?:கோப்பு|ஃபைல்)\s+["']?(.+?)["']?\s*(?:நீக்கு|டெலீட்(?:\s*செய்)?)$/);
  if (tamilDeleteMatch?.[1]) {
    const target = tamilDeleteMatch[1].trim();
    return makeParsed("delete_file", { path: target }, `Move "${target}" to Trash`, true);
  }
  const tanglishDeleteMatch = text.match(/^(?:please\s+)?["']?(.+?)["']?\s+(?:file\s+)?(?:delete|remove|trash)\s+(?:pannu|pannunga|sei|seinga)$/i);
  if (tanglishDeleteMatch?.[1]) {
    const target = tanglishDeleteMatch[1].trim();
    return makeParsed("delete_file", { path: target }, `Move "${target}" to Trash`, true);
  }
  const trashMoveMatch = text.match(/^(?:please\s+)?move\s+(?:the\s+)?(?:file|document)?\s*["']?(.+?)["']?\s+to\s+(?:the\s+)?trash$/i);
  if (trashMoveMatch?.[1]) {
    const target = trashMoveMatch[1].trim();
    return makeParsed("delete_file", { path: target }, `Move "${target}" to Trash`, true);
  }
  const deleteFileMatch = text.match(/^(?:please\s+)?(?:delete|remove|trash)\s+(?:the\s+)?(?:file|document)\s+["']?(.+?)["']?$/i);
  if (deleteFileMatch?.[1]) {
    const target = deleteFileMatch[1].trim();
    return makeParsed("delete_file", { path: target }, `Move "${target}" to Trash`, true);
  }

  const tamilReadMatch = text.match(/^(?:கோப்பு|ஃபைல்)\s+["']?(.+?)["']?\s*(?:படி|காட்டு)$/);
  if (tamilReadMatch?.[1]) {
    const target = tamilReadMatch[1].trim();
    return makeParsed("read_file", { path: target }, `Read file "${target}"`);
  }
  const tanglishReadMatch = text.match(/^(?:please\s+)?["']?(.+?)["']?\s+(?:file\s+)?(?:padi|padikkanum|open\s+panni\s+padi|kaatu)$/i);
  if (tanglishReadMatch?.[1] && (tanglishReadMatch[1].includes("/") || tanglishReadMatch[1].includes("."))) {
    const target = tanglishReadMatch[1].trim();
    return makeParsed("read_file", { path: target }, `Read file "${target}"`);
  }
  const readFileMatch = text.match(/^(?:please\s+)?(?:read|show\s+contents?\s+of|cat)\s+(?:the\s+)?(?:file|document)\s+["']?(.+?)["']?$/i)
    || text.match(/^(?:please\s+)?read\s+["']?(~\/[^\s"']+|[A-Za-z0-9_.-]+\/[^\s"']+)["']?$/i);
  if (readFileMatch?.[1]) {
    const target = readFileMatch[1].trim();
    return makeParsed("read_file", { path: target }, `Read file "${target}"`);
  }

  const overwriteFileMatch = text.match(/^(?:please\s+)?overwrite\s+(?:the\s+)?(?:file|document)\s+["']?([^\s"']+)["']?(?:\s+(?:with|containing)\s+([\s\S]+))?$/i);
  if (overwriteFileMatch?.[1]) {
    const target = overwriteFileMatch[1].trim();
    const content = (overwriteFileMatch[2] || "").replace(/^["']|["']$/g, "");
    return makeParsed("create_file", { path: target, content, overwrite: true }, `Overwrite file "${target}"`, true);
  }
  const createFileMatch = text.match(/^(?:please\s+)?(?:create|make|new)\s+(?:a\s+|the\s+)?(?:file|document)\s+["']?([^\s"']+)["']?(?:\s+(?:with|containing)\s+([\s\S]+))?$/i);
  if (createFileMatch?.[1]) {
    const target = createFileMatch[1].trim();
    const content = (createFileMatch[2] || "").replace(/^["']|["']$/g, "");
    return makeParsed("create_file", { path: target, content, overwrite: false }, `Create file "${target}"`);
  }

  const renameFileMatch = text.match(/^(?:please\s+)?rename\s+(?:the\s+)?(?:file|document)?\s*["']?([^\s"']+)["']?\s+to\s+["']?([^\s"']+)["']?$/i);
  if (renameFileMatch?.[1] && renameFileMatch?.[2] && (renameFileMatch[1].includes("/") || renameFileMatch[1].includes(".") || /\b(?:file|document)\b/i.test(text))) {
    const target = renameFileMatch[1].trim();
    const newName = renameFileMatch[2].trim();
    return makeParsed("rename_file", { path: target, newName, overwrite: false }, `Rename "${target}" to "${newName}"`);
  }

  const moveFileMatch = text.match(/^(?:please\s+)?move\s+(?:the\s+)?(?:file|document)?\s*["']?([^\s"']+)["']?\s+to\s+["']?([^\s"']+)["']?$/i);
  if (
    moveFileMatch?.[1] &&
    moveFileMatch?.[2] &&
    !/\b(?:mouse|cursor|pointer)\b/i.test(moveFileMatch[1]) &&
    (moveFileMatch[1].includes("/") || moveFileMatch[1].includes(".") || moveFileMatch[2].includes("/") || /\b(?:file|document)\b/i.test(text))
  ) {
    const source = moveFileMatch[1].trim();
    const destination = moveFileMatch[2].trim();
    return makeParsed("move_file", { source, destination, overwrite: false }, `Move "${source}" to "${destination}"`);
  }

  // 9b. Open Document / Find Recent Documents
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

  // 11. Close Application (mandatory confirmation -> riskTier: approval)
  if (/பயர்பாக்ஸ்\s*மூடு/.test(text)) {
    return makeParsed("close_app", { app: "firefox" }, 'Close Linux application "firefox"', true);
  }
  const tanglishCloseMatch = text.match(
    /^(?:please\s+)?([a-zA-Z0-9 ._-]{2,32}?)\s+(?:close|quit|kill)\s+(?:pannu|pannunga|sei|seinga)$/i,
  );
  if (tanglishCloseMatch?.[1] && !/\b(?:file|document)\b/i.test(tanglishCloseMatch[1])) {
    const rawApp = tanglishCloseMatch[1].trim().toLowerCase();
    const mapped = APP_ALIASES[rawApp] || rawApp;
    if (/^[a-z0-9][a-z0-9._-]{1,32}$/.test(mapped)) {
      return makeParsed("close_app", { app: mapped }, `Close Linux application "${mapped}"`, true);
    }
  }
  const closeAppMatch = text.match(
    /^(?:please\s+)?(?:force[\s-]+close|close|quit|kill)\s+(?:the\s+)?(?:app(?:lication)?\s+)?(.+)$/i,
  );
  if (closeAppMatch?.[1]) {
    const rawApp = closeAppMatch[1].trim().toLowerCase();
    if (rawApp !== "it" && rawApp !== "this" && rawApp !== "window" && rawApp !== "tab") {
      const mapped = APP_ALIASES[rawApp] || rawApp;
      if (/^[a-z0-9][a-z0-9._-]{1,32}$/.test(mapped)) {
        return makeParsed("close_app", { app: mapped }, `Close Linux application "${mapped}"`, true);
      }
    }
  }

  return null;
}

export type VoiceApprovalDecision = "approve" | "reject";

const VOICE_APPROVAL_TRAILING_RE =
  /[\s,.!?]*(?:\b(?:ultron|please|bro|sir|da|pa|anna)\b[\s,.!?]*)*$/i;

const VOICE_APPROVAL_LEADING_RE =
  /^(?:(?:hey|ok|okay|ultron)[\s,.!?]+)*/i;

// Reject patterns are checked BEFORE approve patterns so phrases like
// "no confirm" or "don't approve" never resolve as an approval.
const VOICE_REJECT_PATTERNS: RegExp[] = [
  /^(?:no|nope|nah|cancel|abort|deny|reject|decline|stop|never\s*mind|forget\s*it)(?:\s+(?:it|that|this|now|action|command|confirm|confirmation|approve|approval|proceed))?$/i,
  /^(?:don'?t|do\s+not)(?:\s+(?:do\s+it|do\s+that|run\s+it|proceed|confirm|approve|execute|send|delete))?$/i,
  /^(?:no\s+thanks|not\s+now|skip\s+it|leave\s+it)$/i,
  // Tanglish rejections
  /^(?:venda|vendam|venam|vendaa|illai|illa|pothum|podhum|niruthu|niruthunga|rattu|ratthu|stop\s+pannu|cancel\s+pannu|cancel\s+pannunga|venda\s+cancel|illa\s+venda)(?:\s+(?:pannu|pannunga|cancel))?$/i,
  // Tamil script rejections
  /^(?:வேண்டாம்|வேண்டா|வேணாம்|இல்லை|இல்ல|ரத்து|ரத்து\s*செய்|ரத்து\s*செய்யுங்கள்|நிறுத்து|நிறுத்துங்கள்|தவிர்|போதும்)$/,
];

const VOICE_APPROVE_PATTERNS: RegExp[] = [
  /^(?:yes|yeah|yep|yup|sure|ok|okay|confirm|approve|approved|proceed|continue|go\s+ahead|do\s+it|execute|run\s+it|confirmed)(?:\s+(?:confirm|approve|proceed|continue|it|that|this|now|please|go\s+ahead|do\s+it|action|command))?$/i,
  /^(?:ok|okay)\s+(?:confirm|approve|proceed|go\s+ahead|do\s+it|run\s+it|execute)$/i,
  /^(?:yes\s+confirm|yes\s+approve|yes\s+proceed|yes\s+go\s+ahead|yes\s+do\s+it)$/i,
  // Tanglish confirmations
  /^(?:aamam|aama|ama|amam|aam|seri|sari|pannu|pannunga|confirm\s+pannu|confirm\s+pannunga|approve\s+pannu|approve\s+pannunga|ok\s+pannu|ok\s+pannunga|seri\s+pannu|seri\s+pannunga|aamam\s+confirm|aama\s+confirm|aama\s+pannu|aamam\s+pannu|pannidunga|pannidu|seinga|sei)$/i,
  // Tamil script confirmations
  /^(?:ஆம்|ஆமாம்|ஆமா|சரி|சம்மதம்|உறுதி|உறுதிப்படுத்து|உறுதி\s*செய்|உறுதி\s*செய்யுங்கள்|தொடர்|தொடருங்கள்|செய்|செய்யுங்கள்|அனுமதி|அனுமதிக்குகிறேன்)$/,
];

/**
 * Parse a short English, Tamil, or Tanglish utterance as a spoken approval
 * or rejection for a pending `riskTier === "approval"` action.
 * Returns null for ambiguous or unrelated sentences.
 */
export function parseVoiceApprovalDecision(rawText: string): VoiceApprovalDecision | null {
  if (typeof rawText !== "string") return null;
  const trimmed = rawText.trim().replace(/\s+/g, " ");
  if (!trimmed || trimmed.length > 80) return null;

  const cleaned = trimmed
    .replace(VOICE_APPROVAL_LEADING_RE, "")
    .replace(VOICE_APPROVAL_TRAILING_RE, "")
    .trim();

  if (!cleaned) return null;

  for (const re of VOICE_REJECT_PATTERNS) {
    if (re.test(cleaned)) return "reject";
  }
  for (const re of VOICE_APPROVE_PATTERNS) {
    if (re.test(cleaned)) return "approve";
  }
  return null;
}

