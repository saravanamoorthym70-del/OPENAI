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
  nautilus: "nautilus",
  "file manager": "nautilus",
  calculator: "gnome-calculator",
  calc: "gnome-calculator",
  "gnome-calculator": "gnome-calculator",
  settings: "gnome-control-center",
  "system settings": "gnome-control-center",
  "vs code": "code",
  vscode: "code",
  code: "code",
  "visual studio code": "code",
  editor: "gnome-text-editor",
  "text editor": "gnome-text-editor",
  "gnome-text-editor": "gnome-text-editor",
  gedit: "gedit",
  libreoffice: "libreoffice",
  writer: "libreoffice",
  spotify: "spotify",
  discord: "discord",
  antigravity: "antigravity",
  vlc: "vlc",
  gimp: "gimp",
  obsidian: "obsidian",
  slack: "slack",
  thunderbird: "thunderbird",
  telegram: "telegram-desktop",
  zoom: "zoom",
  postman: "postman",
  "system monitor": "gnome-system-monitor",
};

export const SITE_URLS: Record<string, string> = {
  github: "https://github.com",
  "git hub": "https://github.com",
  youtube: "https://www.youtube.com",
  gmail: "https://mail.google.com",
  google: "https://www.google.com",
  whatsapp: "https://web.whatsapp.com",
  "whatsapp web": "https://web.whatsapp.com",
  chatgpt: "https://chatgpt.com",
  "chat gpt": "https://chatgpt.com",
  "spotify web": "https://open.spotify.com",
  "web spotify": "https://open.spotify.com",
  "discord web": "https://discord.com/app",
  "slack web": "https://app.slack.com",
  reddit: "https://www.reddit.com",
  stackoverflow: "https://stackoverflow.com",
  "stack overflow": "https://stackoverflow.com",
  twitter: "https://x.com",
  x: "https://x.com",
  linkedin: "https://www.linkedin.com",
  instagram: "https://www.instagram.com",
  facebook: "https://www.facebook.com",
  netflix: "https://www.netflix.com",
  amazon: "https://www.amazon.in",
  wikipedia: "https://en.wikipedia.org",
  notion: "https://www.notion.so",
  figma: "https://www.figma.com",
  drive: "https://drive.google.com",
  "google drive": "https://drive.google.com",
  docs: "https://docs.google.com",
  "google docs": "https://docs.google.com",
  sheets: "https://sheets.google.com",
  "google sheets": "https://sheets.google.com",
  calendar: "https://calendar.google.com",
  "google calendar": "https://calendar.google.com",
  maps: "https://maps.google.com",
  "google maps": "https://maps.google.com",
  claude: "https://claude.ai",
  gemini: "https://gemini.google.com",
  perplexity: "https://www.perplexity.ai",
  huggingface: "https://huggingface.co",
  "hugging face": "https://huggingface.co",
  npm: "https://www.npmjs.com",
  npmjs: "https://www.npmjs.com",
  pypi: "https://pypi.org",
  "hacker news": "https://news.ycombinator.com",
  hackernews: "https://news.ycombinator.com",
};

const SEARCH_ENGINE_URLS: Record<string, (q: string) => string> = {
  google: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}`,
  youtube: (q) => `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`,
  github: (q) => `https://github.com/search?q=${encodeURIComponent(q)}`,
  amazon: (q) => `https://www.amazon.in/s?k=${encodeURIComponent(q)}`,
  wikipedia: (q) => `https://en.wikipedia.org/wiki/Special:Search?search=${encodeURIComponent(q)}`,
};

const WEB_DOMAIN_RE =
  /^(?:www\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.(?:com|org|net|io|dev|ai|app|edu|gov|in|co|me|tv|xyz|info|uk|de|fr|jp|cc|gg|so|sh|tech|cloud|site|online|store|news|wiki)(?:\/[^\s"'`<>|;$]*)?$/i;

const BROWSER_MODIFIER_RE = /\s+(?:in|on|using|via)\s+(?:the\s+)?(?:google\s+chrome|chrome|firefox|mozilla\s+firefox|brave|edge|browser)(?:\s+browser)?$/i;
const LEADING_FILLER_RE = /^(?:(?:please|pls|konjam|machan|hey|ok(?:ay)?|hi)\s+)+/i;
const TRAILING_FILLER_RE =
  /(?:[\s,]+(?:no\s+mor(?:e)?\s+q(?:ns?|uestions?)|without\s+asking(?:\s+(?:any|me))?(?:\s+questions?)?|don'?t\s+ask(?:\s+(?:me|any))?(?:\s+questions?)?|just\s+do\s+it|right\s+now|for\s+me|please|pls|konjam|machan|now|thanks|thank\s+you))+[.?!]*$/i;

export function stripConversationalFillers(raw: string): string {
  let out = raw.trim().replace(LEADING_FILLER_RE, "").trim();
  for (let i = 0; i < 4; i++) {
    const next = out.replace(TRAILING_FILLER_RE, "").trim();
    if (next === out) break;
    out = next;
  }
  return out.replace(/^["']|["']$/g, "").trim();
}

export function stripBrowserModifier(raw: string): string {
  let out = raw.trim();
  for (let i = 0; i < 2; i++) {
    const next = out.replace(BROWSER_MODIFIER_RE, "").trim();
    if (next === out) break;
    out = next;
  }
  return out;
}

export function extractBrowserModifier(raw: string): "chrome" | "firefox" | "brave" | "edge" | undefined {
  const m = raw.trim().match(/(?:^|\s+)(?:in|on|using|via)\s+(?:the\s+)?(?:google\s+chrome|chrome|firefox|mozilla\s+firefox|brave|edge|browser)(?:\s+browser)?$/i);
  if (!m) return undefined;
  const mod = m[0].toLowerCase();
  if (mod.includes("chrome")) return "chrome";
  if (mod.includes("firefox")) return "firefox";
  if (mod.includes("brave")) return "brave";
  if (mod.includes("edge")) return "edge";
  return undefined;
}

const GENERIC_PLAY_WORD_RE = /^(?:songs?|music|tracks?|tunes?)$/i;
const LANG_OR_MOOD_SONG_RE =
  /^(tamil|english|hindi|telugu|malayalam|kannada|punjabi|chill|lofi|lo-fi|party|melody|sad|love|kuthu|pop|rock|jazz|hip[\s-]?hop|classical|workout|study|ambient|trending|new|old|retro|instrumental|acoustic)\s+(?:songs?|music|tracks?|tunes?)$/i;

export function cleanYouTubePlayQuery(rawQuery: string, autoplay: boolean): string {
  let cleaned = stripBrowserModifier(stripConversationalFillers(rawQuery));
  if (!autoplay) return cleaned;
  // Strip leading generic quantifiers like "any ", "random ", "some " for playable song queries
  const stripped = cleaned.replace(/^(?:(?:any|random|some)\s+)+/i, "").trim();
  if (stripped) cleaned = stripped;
  const aStripped = cleaned.replace(/^a\s+(?=(?:random|tamil|english|hindi|telugu|malayalam|kannada|punjabi|chill|lofi|lo-fi|party|melody|sad|love|kuthu|pop|rock|jazz|hip[\s-]?hop|classical|workout|study|ambient|trending|latest|new|old|retro|instrumental|acoustic|song|songs|music|track|tracks|tune|tunes)\b)/i, "").trim();
  if (aStripped) cleaned = aStripped;
  if (GENERIC_PLAY_WORD_RE.test(cleaned)) {
    return "latest tamil hit songs";
  }
  const langMatch = cleaned.match(LANG_OR_MOOD_SONG_RE);
  if (langMatch?.[1]) {
    return `latest ${langMatch[1].toLowerCase()} hit songs`;
  }
  return cleaned;
}

export function resolveSiteOrDomainUrl(rawTarget: string): { url: string; label: string; service?: string } | null {
  const cleaned = stripBrowserModifier(stripConversationalFillers(rawTarget));
  if (!cleaned || /[\x00-\x1f"'`<>|;$]/.test(cleaned)) {
    return null;
  }
  const lower = cleaned.toLowerCase().replace(/^the\s+/, "").replace(/\s+(?:website|site|web\s*app)$/, "").trim();
  if (SITE_URLS[lower]) {
    return {
      url: SITE_URLS[lower],
      label: cleaned,
      service: lower.replace(/\s+/g, "_"),
    };
  }
  if (/\s/.test(cleaned)) {
    return null;
  }
  // Reject dangerous non-http(s) schemes explicitly
  if (/^[a-z][a-z0-9+.-]*:/i.test(cleaned)) {
    if (/^https:\/\//i.test(cleaned) || /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(cleaned)) {
      return { url: cleaned, label: cleaned };
    }
    return null;
  }
  if (/^localhost(?::\d+)?(?:\/[^\s"'`<>|;$]*)?$/i.test(cleaned) || /^127\.0\.0\.1(?::\d+)?(?:\/[^\s"'`<>|;$]*)?$/i.test(cleaned)) {
    return { url: `http://${cleaned}`, label: cleaned };
  }
  if (WEB_DOMAIN_RE.test(cleaned)) {
    return { url: `https://${cleaned}`, label: cleaned };
  }
  return null;
}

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

  // 3b. YouTube Play / Search / Open (EN / Tanglish) & Universal Website Opener
  const makeYouTubeAction = (
    rawQuery: string,
    verbLabel: string,
    autoplay = true,
    browser?: "chrome" | "firefox" | "brave" | "edge",
  ): ParsedDesktopVoiceCommand => {
    const cleanQuery = cleanYouTubePlayQuery(rawQuery, autoplay);
    const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(cleanQuery)}`;
    const browserSuffix = browser ? ` in ${browser.charAt(0).toUpperCase() + browser.slice(1)}` : "";
    return makeParsed(
      "open_url",
      {
        url,
        query: cleanQuery,
        service: "youtube",
        ...(autoplay ? { autoplay: true } : {}),
        ...(browser ? { browser } : {}),
      },
      `${verbLabel} "${cleanQuery}" on YouTube${browserSuffix}`,
    );
  };

  // Normalize trailing fillers once for compound media/site patterns while preserving original text for typed payloads
  const cleanText = stripConversationalFillers(text);

  // Compound YouTube + play/search FIRST (allows optional browser modifier like "in chrome", "in firefox", "in browser")
  const ytOpenAndDoMatch = cleanText.match(
    /^(?:please\s+)?(?:open|launch|go\s+to|visit)\s+(?:the\s+)?youtube(?:\s+((?:in|on|using|via)\s+(?:the\s+)?(?:google\s+chrome|chrome|firefox|mozilla\s+firefox|brave|edge|browser)))?(?:\s+and)?\s+(?:search(?:\s+for)?|find|look\s+up|play|stream|put\s+on)\s+(?:the\s+)?(.+?)(?:\s+(?:in|on)\s+youtube)?$/i,
  );
  if (ytOpenAndDoMatch?.[2]?.trim()) {
    const prefixBrowser = ytOpenAndDoMatch[1] ? extractBrowserModifier(` ${ytOpenAndDoMatch[1]}`) : undefined;
    const trailingBrowser = extractBrowserModifier(ytOpenAndDoMatch[2]);
    const browser = trailingBrowser ?? prefixBrowser;
    const q = stripBrowserModifier(stripConversationalFillers(ytOpenAndDoMatch[2]));
    if (q) {
      const isPlay = /\b(?:play|stream|put\s+on)\b/i.test(cleanText);
      return makeYouTubeAction(q, isPlay ? "Open YouTube to play" : "Search YouTube for", isPlay, browser);
    }
  }

  const ytPlayMatch = cleanText.match(
    /^(?:please\s+)?(?:play|stream|put\s+on|listen\s+to)\s+(?:the\s+)?(.+?)\s+(?:in|on)\s+youtube(?:\s+(?:in|on|using|via)\s+(?:the\s+)?(?:google\s+chrome|chrome|firefox|mozilla\s+firefox|brave|edge|browser))?$/i,
  );
  if (ytPlayMatch?.[1]?.trim()) {
    const browser = extractBrowserModifier(cleanText);
    const q = stripBrowserModifier(stripConversationalFillers(ytPlayMatch[1]));
    if (q) return makeYouTubeAction(q, "Open YouTube to play", true, browser);
  }

  const ytSearchMatch = cleanText.match(
    /^(?:please\s+)?(?:search(?:\s+for)?|find|look\s+up)\s+(.+?)\s+(?:in|on)\s+youtube(?:\s+(?:in|on|using|via)\s+(?:the\s+)?(?:google\s+chrome|chrome|firefox|mozilla\s+firefox|brave|edge|browser))?$/i,
  );
  if (ytSearchMatch?.[1]?.trim()) {
    const browser = extractBrowserModifier(cleanText);
    const q = stripBrowserModifier(stripConversationalFillers(ytSearchMatch[1]));
    if (q) return makeYouTubeAction(q, "Search YouTube for", false, browser);
  }

  const ytTanglishMatch = cleanText.match(
    /^(?:please\s+)?youtube[\s-]*(?:la|il)\s+(.+?)\s+(?:play\s+pannu|play\s+pannunga|podu|podunga|search\s+pannu|thedu)$/i,
  );
  if (ytTanglishMatch?.[1]?.trim()) {
    const isSearch = /(?:search\s+pannu|thedu)$/i.test(cleanText);
    return makeYouTubeAction(ytTanglishMatch[1], "Open YouTube to play", !isSearch);
  }

  if (
    /^(?:please\s+)?(?:open|launch|start|go\s+to|visit)\s+(?:the\s+)?youtube(?:\s+(?:website|site))?(?:\s+(?:in|on|using|via)\s+(?:the\s+)?(?:google\s+chrome|chrome|firefox|mozilla\s+firefox|brave|edge|browser))?$/i.test(
      cleanText,
    )
  ) {
    const browser = extractBrowserModifier(cleanText);
    return makeParsed(
      "open_url",
      { url: "https://www.youtube.com", service: "youtube", ...(browser ? { browser } : {}) },
      browser ? `Open YouTube in ${browser.charAt(0).toUpperCase() + browser.slice(1)}` : "Open YouTube in default browser",
    );
  }

  // 3c. Search on Google / YouTube / GitHub / Amazon / Wikipedia
  const siteSearchOnMatch = cleanText.match(
    /^(?:please\s+)?(?:search(?:\s+for)?|look\s+up|find)\s+["']?(.+?)["']?\s+(?:on|in)\s+(google|youtube|github|amazon|wikipedia)$/i,
  );
  if (siteSearchOnMatch?.[1]?.trim() && siteSearchOnMatch?.[2]) {
    const engine = siteSearchOnMatch[2].toLowerCase();
    const query = stripBrowserModifier(stripConversationalFillers(siteSearchOnMatch[1]));
    const builder = SEARCH_ENGINE_URLS[engine];
    if (builder && query) {
      return makeParsed(
        "open_url",
        { url: builder(query), query, service: engine },
        `Search ${engine} for "${query}"`,
      );
    }
  }
  const siteSearchEngineFirst = cleanText.match(
    /^(?:please\s+)?search\s+(google|youtube|github|amazon|wikipedia)\s+(?:for\s+)?["']?(.+?)["']?$/i,
  );
  if (siteSearchEngineFirst?.[1] && siteSearchEngineFirst?.[2]?.trim()) {
    const engine = siteSearchEngineFirst[1].toLowerCase();
    const query = stripBrowserModifier(stripConversationalFillers(siteSearchEngineFirst[2]));
    const builder = SEARCH_ENGINE_URLS[engine];
    if (builder && query) {
      return makeParsed(
        "open_url",
        { url: builder(query), query, service: engine },
        `Search ${engine} for "${query}"`,
      );
    }
  }

  // 3d-0. Zero-question "play any song" / "play music" / "play a random <lang/mood> song" autoplay fast-path
  const genericPlayMatch = cleanText.match(
    /^(?:please\s+)?(?:play|put\s+on|stream)\s+(?:(?:any|a|some|random)(?:\s+random)?\s+)?(?:(tamil|english|hindi|telugu|malayalam|kannada|punjabi|chill|lofi|lo-fi|party|melody|sad|love|kuthu|pop|rock|jazz|hip[\s-]?hop|classical|workout|study|ambient|trending|latest|new|old|retro|instrumental|acoustic)\s+)?(?:songs?|music|tracks?|tunes?)(?:\s+(?:in|on|using|via)\s+(?:the\s+)?(?:google\s+chrome|chrome|firefox|mozilla\s+firefox|brave|edge|browser))?$/i,
  );
  if (genericPlayMatch) {
    const browser = extractBrowserModifier(cleanText);
    const moodOrLang = genericPlayMatch[1]?.trim().toLowerCase();
    const query = moodOrLang ? `${moodOrLang} hit songs` : "latest tamil hit songs";
    return makeYouTubeAction(query, "Open YouTube to play", true, browser);
  }

  // 3d. Bare "play <song/video query>" -> YouTube autoplay BEFORE generic open <site>/<app>
  const barePlayMatch = cleanText.match(
    /^(?:please\s+)?(?:play|put\s+on|stream)\s+(?:the\s+)?(.+?)$/i,
  );
  if (barePlayMatch?.[1]?.trim()) {
    const browser = extractBrowserModifier(cleanText);
    const playTarget = stripBrowserModifier(stripConversationalFillers(barePlayMatch[1]));
    if (
      playTarget &&
      !/^(?:the\s+)?(?:music|media|song|video|audio|playback|pause|it|that|this|next|previous|prev)$/i.test(playTarget) &&
      !/^\/?\s*pause$/i.test(playTarget)
    ) {
      return makeYouTubeAction(playTarget, "Open YouTube to play", true, browser);
    }
  }

  // 3e. Universal website / bare domain / URL opener ("open github", "open github in chrome", "open youtube in chrome", "go to https://...")
  const openSiteMatch = cleanText.match(
    /^(?:please\s+)?(?:go\s+to|visit|navigate\s+to|open|launch|start)\s+(?:the\s+)?(.+?)(?:\s+(?:website|site))?(?:\s+(?:in|on|using|via)\s+(?:the\s+)?(?:google\s+chrome|chrome|firefox|mozilla\s+firefox|brave|edge|browser))?$/i,
  );
  if (openSiteMatch?.[1]?.trim()) {
    const browser = extractBrowserModifier(cleanText);
    const target = stripBrowserModifier(openSiteMatch[1].trim());
    if (/^(?:javascript|data|vbscript|file|ftp|about|chrome):/i.test(target)) {
      return null;
    }
    const resolvedSite = resolveSiteOrDomainUrl(target);
    if (resolvedSite) {
      return makeParsed(
        "open_url",
        {
          url: resolvedSite.url,
          ...(resolvedSite.service ? { service: resolvedSite.service } : {}),
          ...(browser ? { browser } : {}),
        },
        browser
          ? `Open ${resolvedSite.label} in ${browser.charAt(0).toUpperCase() + browser.slice(1)}`
          : `Open ${resolvedSite.label} in default browser`,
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

  // 9c. Autonomous Linux System, File & Controlled Terminal Control (EN / Tamil / Tanglish)
  // Level 1: Installed applications
  if (
    /\b(?:check\s+which\s+applications?\s+are\s+installed|which\s+(?:apps?|applications?)\s+are\s+installed|list\s+installed\s+(?:apps?|applications?)|show\s+installed\s+(?:apps?|applications?)|get\s+installed\s+(?:apps?|applications?)|installed\s+(?:apps?|applications?)\s+(?:kaatu|kaatunga|sollu|sollunga|list))\b/i.test(lower) ||
    /நிறுவப்பட்ட\s*(?:செயலி(?:கள்|களை|கை)?|ஆப்கள்|ஆப்களை|பயன்பாடுகள்|பயன்பாடுகளை)/.test(text)
  ) {
    return makeParsed("get_installed_apps", {}, "List installed Linux desktop applications");
  }

  // Level 1: Running processes
  if (
    /\b(?:show|list|get|check|what\s+are)\s+(?:the\s+|all\s+)?(?:running\s+)?processes\b/i.test(lower) ||
    /\b(?:running\s+)?processes\s+(?:kaatu|kaatunga|sollu|sollunga|list\s+pannu)\b/i.test(lower) ||
    /(?:இயங்கும்\s*)?செயல்முறை(?:கள்|களை)?/.test(text)
  ) {
    return makeParsed("list_processes", {}, "List running Linux processes");
  }

  // Level 1: Services
  if (
    /\b(?:show|list|get|check|what\s+are)\s+(?:the\s+|all\s+|running\s+)?(?:systemd\s+|system\s+|user\s+)?services\b/i.test(lower) ||
    /\bservices\s+(?:kaatu|kaatunga|sollu|sollunga|list\s+pannu|status\s+sollu)\b/i.test(lower) ||
    /(?:சிஸ்டம்\s*)?சேவை(?:கள்|களை)?/.test(text)
  ) {
    const scope = /\buser\s+services\b/i.test(lower) ? "user" : "system";
    return makeParsed("list_services", { scope }, `List ${scope} systemd services`);
  }

  // Level 1: Directory listing ("open my Documents folder", "list directory src", "Documents folder open pannu")
  const tamilDirMatch = text.match(/^(?:என்\s+)?["']?([A-Za-z0-9_./~-]+|ஆவணங்கள்|டெஸ்க்டாப்|பதிவிறக்கங்கள்)["']?\s*(?:கோப்புறையை|ஃபோல்டரை|கோப்புறை)\s*(?:திற|காட்டு|பார்)$/);
  if (tamilDirMatch?.[1]) {
    const raw = tamilDirMatch[1].trim();
    const mapped =
      raw === "ஆவணங்கள்"
        ? "Documents"
        : raw === "டெஸ்க்டாப்"
          ? "Desktop"
          : raw === "பதிவிறக்கங்கள்"
            ? "Downloads"
            : raw;
    return makeParsed("list_directory", { path: mapped }, `List directory "${mapped}"`);
  }
  const tanglishDirMatch = text.match(/^(?:please\s+)?(?:en\s+)?["']?([A-Za-z0-9_./~-]+)["']?\s+(?:folder|directory)\s+(?:open\s+pannu|open\s+pannunga|kaatu|kaatunga|list\s+pannu)$/i)
    || text.match(/^(?:please\s+)?["']?([A-Za-z0-9_./~-]+)["']?\s+la\s+enna\s+files?\s+irukku$/i);
  if (tanglishDirMatch?.[1]) {
    const target = tanglishDirMatch[1].trim();
    return makeParsed("list_directory", { path: target }, `List directory "${target}"`);
  }
  const enDirMatch = text.match(/^(?:please\s+)?(?:open|list|show|browse)\s+(?:my\s+|the\s+)?["']?([A-Za-z0-9_./~-]+)["']?\s+(?:folder|directory)$/i)
    || text.match(/^(?:please\s+)?(?:list\s+directory|list\s+folder|ls)\s+["']?([A-Za-z0-9_./~-]+)["']?$/i);
  if (enDirMatch?.[1]) {
    const target = enDirMatch[1].trim();
    return makeParsed("list_directory", { path: target }, `List directory "${target}"`);
  }

  // Level 1: File search by extension ("find all Python files in ...")
  const extAliases: Record<string, string> = {
    python: "py",
    py: "py",
    typescript: "ts",
    ts: "ts",
    tsx: "tsx",
    javascript: "js",
    js: "js",
    markdown: "md",
    md: "md",
    json: "json",
    shell: "sh",
    bash: "sh",
    pdf: "pdf",
    text: "txt",
    txt: "txt",
  };
  const findExtMatch = text.match(
    /^(?:please\s+)?(?:find|search(?:\s+for)?|list|show)\s+(?:all\s+|my\s+)?(python|py|typescript|ts|tsx|javascript|js|markdown|md|json|shell|bash|pdf|text|txt)\s+files?(?:\s+(?:in|inside|under)\s+(?:my\s+|the\s+)?["']?([A-Za-z0-9_./~-]+)["']?)?$/i,
  );
  if (findExtMatch?.[1]) {
    const ext = extAliases[findExtMatch[1].toLowerCase()] || findExtMatch[1].toLowerCase();
    const searchPath = findExtMatch[2]?.trim();
    return makeParsed(
      "search_files",
      { extension: ext, ...(searchPath ? { path: searchPath } : {}) },
      `Search for .${ext} files${searchPath ? ` in "${searchPath}"` : ""}`,
    );
  }
  const tanglishSearchExt = text.match(
    /^(?:please\s+)?(?:ella\s+)?(python|py|typescript|ts|javascript|js|markdown|md|json|pdf|txt)\s+files?\s+(?:thedu|thedunga|search\s+pannu|kaatu)$/i,
  );
  if (tanglishSearchExt?.[1]) {
    const ext = extAliases[tanglishSearchExt[1].toLowerCase()] || tanglishSearchExt[1].toLowerCase();
    return makeParsed("search_files", { extension: ext }, `Search for .${ext} files`);
  }
  if (/எல்லா\s*(?:Python|பைதான்)\s*கோப்பு.*தேடு/i.test(text)) {
    return makeParsed("search_files", { extension: "py" }, "Search for .py files");
  }

  // Level 2: Create directory ("create a folder named experiments", "make directory experiments")
  const tamilMkdirMatch = text.match(/["']?([A-Za-z0-9_./~-]+)["']?\s*(?:என்ற\s*)?(?:கோப்புறையை|ஃபோல்டரை|கோப்புறை)\s*(?:உருவாக்கு|உருவாக்குங்கள்|செய்)$/);
  if (tamilMkdirMatch?.[1]) {
    const target = tamilMkdirMatch[1].trim();
    return makeParsed("make_directory", { path: target, parents: true }, `Create directory "${target}"`, true);
  }
  const tanglishMkdirMatch = text.match(/^(?:please\s+)?["']?([A-Za-z0-9_./~-]+)["']?\s+(?:folder|directory)\s+(?:create\s+pannu|create\s+pannunga|uruvakku)$/i);
  if (tanglishMkdirMatch?.[1]) {
    const target = tanglishMkdirMatch[1].trim();
    return makeParsed("make_directory", { path: target, parents: true }, `Create directory "${target}"`, true);
  }
  const enMkdirMatch = text.match(
    /^(?:please\s+)?(?:create|make|new)\s+(?:a\s+|the\s+)?(?:folder|directory)(?:\s+named|\s+called)?\s+["']?([A-Za-z0-9_./~-]+)["']?$/i,
  ) || text.match(/^(?:please\s+)?mkdir\s+(?:-p\s+)?["']?([A-Za-z0-9_./~-]+)["']?$/i);
  if (enMkdirMatch?.[1]) {
    const target = enMkdirMatch[1].trim();
    return makeParsed("make_directory", { path: target, parents: true }, `Create directory "${target}"`, true);
  }

  // Level 2: Copy file ("copy notes.txt to backup.txt", "copy file a.txt to b.txt")
  const tamilCopyMatch = text.match(/^["']?([A-Za-z0-9_./~-]+)["']?\s*ஐ\s*["']?([A-Za-z0-9_./~-]+)["']?\s*(?:க்கு|இல்)\s*(?:நகலெடு|காப்பி\s*செய்)$/);
  if (tamilCopyMatch?.[1] && tamilCopyMatch?.[2]) {
    const source = tamilCopyMatch[1].trim();
    const destination = tamilCopyMatch[2].trim();
    return makeParsed("copy_file", { source, destination, overwrite: false }, `Copy "${source}" to "${destination}"`, true);
  }
  const tanglishCopyMatch = text.match(/^(?:please\s+)?["']?([A-Za-z0-9_./~-]+)["']?\s+(?:ah|ai|a)\s+["']?([A-Za-z0-9_./~-]+)["']?\s+(?:ku|ukku)\s+copy\s+(?:pannu|pannunga)$/i);
  if (tanglishCopyMatch?.[1] && tanglishCopyMatch?.[2]) {
    const source = tanglishCopyMatch[1].trim();
    const destination = tanglishCopyMatch[2].trim();
    return makeParsed("copy_file", { source, destination, overwrite: false }, `Copy "${source}" to "${destination}"`, true);
  }
  const enCopyFileMatch = text.match(
    /^(?:please\s+)?copy\s+(?:the\s+)?(?:file|document)?\s*["']?([A-Za-z0-9_./~-]+\.[A-Za-z0-9]+|[A-Za-z0-9_./~-]+\/[A-Za-z0-9_.-]+)["']?\s+to\s+["']?([A-Za-z0-9_./~-]+)["']?$/i,
  );
  if (enCopyFileMatch?.[1] && enCopyFileMatch?.[2] && !/^clipboard$/i.test(enCopyFileMatch[2])) {
    const source = enCopyFileMatch[1].trim();
    const destination = enCopyFileMatch[2].trim();
    return makeParsed("copy_file", { source, destination, overwrite: false }, `Copy "${source}" to "${destination}"`, true);
  }

  // Level 2: Install package / dev dependency ("install dev dependency lodash", "install package jq")
  const installPkgMatch = text.match(
    /^(?:please\s+)?install\s+(?:the\s+)?(?:dev\s+dependency|dependency|package|npm\s+package|apt\s+package)\s+["']?([a-z0-9][a-z0-9+.-]{0,80})["']?$/i,
  );
  if (installPkgMatch?.[1]) {
    const pkg = installPkgMatch[1].trim().toLowerCase();
    return makeParsed("install_package", { packageName: pkg }, `Install package "${pkg}"`, true);
  }

  const downloadMatch = text.match(
    /^(?:please\s+)?download\s+(https?:\/\/\S+)(?:\s+as\s+([a-zA-Z0-9._-]+))?$/i,
  );
  if (downloadMatch?.[1]) {
    const dlUrl = downloadMatch[1].trim();
    const fname = downloadMatch[2]?.trim();
    return makeParsed(
      "download_file",
      fname ? { url: dlUrl, filename: fname } : { url: dlUrl },
      `Download "${fname || dlUrl}" into ~/Downloads`,
      true,
    );
  }

  // Controlled terminal tests shortcut ("run the ULTRON tests", "run npm test")
  if (/\b(?:run|execute)\s+(?:the\s+)?ultron\s+tests?\b/i.test(lower) || /^(?:please\s+)?run\s+npm\s+test$/i.test(lower)) {
    return makeParsed("run_terminal_command", { command: "npm", args: ["test"] }, "Run the ULTRON test suite", true);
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
  const tanglishOpenMatch = text.match(/^(?:please\s+)?([a-zA-Z0-9 ._-]{2,40}?)\s+(?:open|start)\s+(?:pannu|pannunga|seinga|sei)$/i);
  if (tanglishOpenMatch?.[1]) {
    const rawTarget = tanglishOpenMatch[1].trim().toLowerCase();
    const resolvedSite = resolveSiteOrDomainUrl(rawTarget);
    if (resolvedSite && !APP_ALIASES[rawTarget]) {
      return makeParsed(
        "open_url",
        { url: resolvedSite.url, ...(resolvedSite.service ? { service: resolvedSite.service } : {}) },
        `Open ${resolvedSite.label} in default browser`,
      );
    }
    const mapped = APP_ALIASES[rawTarget];
    if (mapped) {
      return makeParsed("open_application", { app: mapped }, `Launch Linux application "${mapped}"`);
    }
    if (/^[a-z0-9][a-z0-9._-]{1,40}$/.test(rawTarget)) {
      return makeParsed("open_application", { app: rawTarget }, `Launch Linux application "${rawTarget}"`);
    }
  }
  const openAppMatch = cleanText.match(/^(?:please\s+)?(?:open|launch|start)\s+(?:the\s+)?(?:app(?:lication)?\s+)?(.+)$/i);
  if (openAppMatch?.[1]) {
    const strippedTarget = stripBrowserModifier(stripConversationalFillers(openAppMatch[1]));
    const rawApp = strippedTarget.trim().toLowerCase();
    // Avoid hijacking SPA navigation or conversational phrases like "open chat" / "open settings page"
    if (
      rawApp === "chat" ||
      rawApp === "dashboard" ||
      rawApp === "companion" ||
      rawApp === "agents" ||
      rawApp === "data sources" ||
      rawApp === "it" ||
      rawApp === "that" ||
      rawApp === "this" ||
      rawApp.endsWith(" page")
    ) {
      return null;
    }
    // Never fall back to searching for a .desktop entry if the stripped target is actually a known website/domain
    const fallbackSite = resolveSiteOrDomainUrl(strippedTarget);
    if (fallbackSite && !APP_ALIASES[rawApp]) {
      return makeParsed(
        "open_url",
        { url: fallbackSite.url, ...(fallbackSite.service ? { service: fallbackSite.service } : {}) },
        `Open ${fallbackSite.label} in default browser`,
      );
    }
    const mapped = APP_ALIASES[rawApp];
    if (mapped) {
      return makeParsed("open_application", { app: mapped }, `Launch Linux application "${mapped}"`);
    }
    // Single or multi-word safe app identifier like "open gimp", "launch alacritty", "open antigravity"
    if (/^[a-z0-9][a-z0-9._ -]{1,48}$/.test(rawApp) && !/\b(?:and|for|with|from|to|the|my|a|an|file|document|folder|directory)\b/i.test(rawApp)) {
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
    .replace(/,/g, " ")
    .replace(/\s+/g, " ")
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

export { parseReliabilityVoiceCommand, type ReliabilityVoiceAction } from "./reliabilityEngine.ts";

export function normalizeVoiceTranscript(rawText: string): string {
  if (typeof rawText !== "string") return "";
  let s = rawText
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:(?:hey|ok(?:ay)?|hi)\s+)?ultron[,\s:!-]+/i, "")
    .trim();

  if (!s) return "";

  // 1. Phonetic / accent mishearing normalization
  const phoneticRules: Array<[RegExp, string]> = [
    [/\b(?:u|you)\s+tube\b/gi, "youtube"],
    [/\bre\s+fresh\b/gi, "refresh"],
    [/\bbright\s+ness\b/gi, "brightness"],
    [/\bnew\s+tap\b/gi, "new tab"],
    [/\bclose\s+tap\b/gi, "close tab"],
    [/\balt\s+tap\b/gi, "alt tab"],
    [/\bv\s*s\s+code\b/gi, "vscode"],
    [/\bgit\s+hub\b/gi, "github"],
  ];
  for (const [re, replacement] of phoneticRules) {
    s = s.replace(re, replacement);
  }

  // 2. Strip conversational fillers (EN, Tamil, Tanglish)
  s = s
    .replace(/\b(?:um+|uh+|er+)\b[,\s]*/gi, " ")
    .replace(/\b(?:no\s+mor(?:e)?\s+q(?:ns?|uestions?)|without\s+asking(?:\s+(?:any|me))?(?:\s+questions?)?)\b/gi, " ")
    .replace(/\b(?:konjam|machan)\b/gi, " ")
    .replace(/\bplease\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  // 3. Collapse immediate duplicated words and multi-word phrases (e.g., "refresh page refresh page" -> "refresh page")
  const tokens = s.split(" ").filter(Boolean);
  if (tokens.length >= 2) {
    // Pass A: collapse repeated n-gram phrases (longest first, up to half length)
    let changed = true;
    let guard = 0;
    while (changed && guard < 4) {
      changed = false;
      guard++;
      const maxSpan = Math.min(8, Math.floor(tokens.length / 2));
      for (let span = maxSpan; span >= 1; span--) {
        for (let i = 0; i + span * 2 <= tokens.length; i++) {
          let match = true;
          for (let k = 0; k < span; k++) {
            const a = tokens[i + k].toLowerCase().replace(/^[,.;!?]+|[,.;!?]+$/g, "");
            const b = tokens[i + span + k].toLowerCase().replace(/^[,.;!?]+|[,.;!?]+$/g, "");
            if (!a || a !== b) {
              match = false;
              break;
            }
          }
          if (match) {
            tokens.splice(i + span, span);
            changed = true;
            break;
          }
        }
        if (changed) break;
      }
    }
    s = tokens.join(" ");
  }

  return s.replace(/^[,.\s]+|[,.\s]+$/g, "").replace(/\s+/g, " ").trim();
}

export type VoiceControlCommand =
  | { kind: "stop_speech" }
  | { kind: "stop_all" }
  | { kind: "stop_task" }
  | { kind: "pause_task" }
  | { kind: "resume_task" }
  | null;

export function parseVoiceControlCommand(rawText: string): VoiceControlCommand {
  const cleaned = normalizeVoiceTranscript(rawText).replace(/[.?!]+$/, "").trim();
  const lower = cleaned.toLowerCase();
  if (!cleaned) return null;

  if (
    /^(?:stop\s+(?:speaking|talking|reading|tts|audio|voice|speech)|be\s+quiet|shut\s+up|quiet\s+please|mute\s+(?:voice|speech)|pesadhe|pesatha|பேசாதே|சத்தம்\s*நிறுத்து)$/i.test(
      lower,
    ) ||
    /பேசாதே|வாய்ஸ்\s*நிறுத்து/.test(cleaned)
  ) {
    return { kind: "stop_speech" };
  }

  if (
    /^(?:stop\s+everything|freeze|emergency\s+stop|abort\s+all|cancel\s+all|stop\s+all(?:\s+tasks?)?|ellam\s+stop\s+pannu|எல்லாவற்றையும்\s*நிறுத்து)$/i.test(
      lower,
    ) ||
    /எல்லாவற்றையும்\s*நிறுத்து/.test(cleaned)
  ) {
    return { kind: "stop_all" };
  }

  if (
    /^(?:stop(?:\s+(?:the\s+)?(?:current|active)\s+task|\s+task)?|cancel(?:\s+(?:the\s+)?(?:current|active)\s+task|\s+task)?|abort(?:\s+(?:the\s+)?(?:current|active)\s+task|\s+task)?|niruthu|stop\s+pannu|நடக்கிற\s*வேலையை\s*நிறுத்து|வேலையை\s*நிறுத்து|நிறுத்து)$/i.test(
      lower,
    ) ||
    /^(?:நடக்கிற\s*வேலையை\s*நிறுத்து|வேலையை\s*நிறுத்து|நிறுத்து)$/.test(cleaned)
  ) {
    return { kind: "stop_task" };
  }

  if (
    /^(?:pause(?:\s+(?:the\s+)?(?:current|active)\s+task|\s+task)?|hold\s+task|pause\s+pannu|நிறுத்தி\s*வை)$/i.test(
      lower,
    ) ||
    /நிறுத்தி\s*வை/.test(cleaned)
  ) {
    return { kind: "pause_task" };
  }

  if (
    /^(?:resume(?:\s+(?:the\s+)?(?:current|active|paused)\s+task|\s+task)?|continue(?:\s+(?:the\s+)?task)?|thodaru|continue\s+pannu|தொடர்)$/i.test(
      lower,
    ) ||
    /^(?:தொடர்|தொடருங்கள்)$/.test(cleaned)
  ) {
    return { kind: "resume_task" };
  }

  return null;
}


