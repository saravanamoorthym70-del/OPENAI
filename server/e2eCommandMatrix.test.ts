import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request, type Response } from "express";
import {
  parseDesktopVoiceCommand,
  parseVoiceApprovalDecision,
  parseVoiceControlCommand,
  resolveSiteOrDomainUrl,
  stripBrowserModifier,
  stripConversationalFillers,
} from "./voiceCommandRouter.ts";
import {
  classifyIntent,
  detectLanguage,
  isHighRiskActionPhrase,
  mapNormalizedToPixels,
} from "./intentRouter.ts";
import {
  redactSecrets,
  validateLoopbackAgentUrl,
  validateToolArguments,
} from "./safety.ts";
import { classifyTerminalCommand, TerminalExecutor } from "./terminalExecutor.ts";
import { TOOL_CANONICAL_ALIASES, UniversalToolRegistry } from "./universalToolRegistry.ts";
import { PermissionManager } from "./permissionManager.ts";
import { PersistentMemoryStore } from "./memoryStore.ts";
import { AuditLogger, SessionAuthManager, type AuthedRequest } from "./security.ts";
import { UniversalActionEngine } from "./universalActionEngine.ts";
import { VisualContextStore } from "./desktopEngine.ts";
import { createCompanionRuntime } from "./companionRouter.ts";
import { createSkydiveRouter } from "./skydiveRouter.ts";
import { createUaeRouter } from "./uaeRouter.ts";
import { createVoiceBridgeRouter } from "./voiceRouter.ts";
import { VoiceIntelligenceBridge } from "./voiceIntelligenceBridge.ts";

// ---------------------------------------------------------------------------
// 1. Helper strip tests: conversational fillers & browser modifiers
// ---------------------------------------------------------------------------
const FILLER_CASES: Array<[string, string]> = [
  ["any tamil song no mor qns", "any tamil song"],
  ["ar rahman hits no more questions", "ar rahman hits"],
  ["relaxing piano without asking", "relaxing piano"],
  ["jazz music without asking me", "jazz music"],
  ["lofi beats don't ask", "lofi beats"],
  ["ilayaraja melodies just do it", "ilayaraja melodies"],
  ["latest tamil trailer please", "latest tamil trailer"],
  ["anirudh songs pls", "anirudh songs"],
  ["news live right now", "news live"],
  ["classical music now", "classical music"],
  ["podcast episode for me", "podcast episode"],
  ["ambient rain thanks", "ambient rain"],
  ["workout mix thank you", "workout mix"],
  ["youtube no mor qns", "youtube"],
];

for (const [input, expected] of FILLER_CASES) {
  test(`stripConversationalFillers: "${input}" -> "${expected}"`, () => {
    assert.equal(stripConversationalFillers(input), expected);
  });
}

const BROWSER_MODIFIER_CASES: Array<[string, string]> = [
  ["youtube in chrome", "youtube"],
  ["youtube in google chrome", "youtube"],
  ["github in firefox", "github"],
  ["github in mozilla firefox", "github"],
  ["wikipedia on brave", "wikipedia"],
  ["reddit via edge", "reddit"],
  ["amazon using the browser", "amazon"],
  ["stackoverflow.com in the chrome", "stackoverflow.com"],
  ["calculator", "calculator"],
];

for (const [input, expected] of BROWSER_MODIFIER_CASES) {
  test(`stripBrowserModifier: "${input}" -> "${expected}"`, () => {
    assert.equal(stripBrowserModifier(input), expected);
  });
}

// ---------------------------------------------------------------------------
// 2. Compound YouTube / autoplay / bare play / Tanglish routing matrix
// ---------------------------------------------------------------------------
interface RouteExpectation {
  input: string;
  tool: string;
  urlIncludes?: string;
  urlExcludes?: string;
  autoplay?: boolean;
  app?: string;
  intent?: string;
}

const YOUTUBE_COMPOUND_CASES: RouteExpectation[] = [
  {
    input: "open youtube in chrome and play any tamil song no mor qns",
    tool: "open_url",
    urlIncludes: "youtube.com/results?search_query=any%20tamil%20song",
    urlExcludes: "no%20mor%20qns",
    autoplay: true,
    intent: "desktop_action",
  },
  {
    input: "open youtube in google chrome and play ar rahman hits please",
    tool: "open_url",
    urlIncludes: "youtube.com/results?search_query=ar%20rahman%20hits",
    urlExcludes: "please",
    autoplay: true,
    intent: "desktop_action",
  },
  {
    input: "open youtube in firefox and play lo-fi beats without asking",
    tool: "open_url",
    urlIncludes: "youtube.com/results?search_query=lo-fi%20beats",
    urlExcludes: "without%20asking",
    autoplay: true,
    intent: "desktop_action",
  },
  {
    input: "open youtube in browser and play jazz music now",
    tool: "open_url",
    urlIncludes: "youtube.com/results?search_query=jazz%20music",
    urlExcludes: "now",
    autoplay: true,
    intent: "desktop_action",
  },
  {
    input: "open youtube and play ilayaraja songs no more questions",
    tool: "open_url",
    urlIncludes: "youtube.com/results?search_query=ilayaraja%20songs",
    urlExcludes: "questions",
    autoplay: true,
    intent: "desktop_action",
  },
  {
    input: "open youtube on chrome and stream classical guitar",
    tool: "open_url",
    urlIncludes: "youtube.com/results?search_query=classical%20guitar",
    autoplay: true,
    intent: "desktop_action",
  },
  {
    input: "open youtube and search python tutorial please",
    tool: "open_url",
    urlIncludes: "youtube.com/results?search_query=python%20tutorial",
    urlExcludes: "please",
    autoplay: false,
    intent: "desktop_action",
  },
  {
    input: "play any tamil song on youtube",
    tool: "open_url",
    urlIncludes: "youtube.com/results?search_query=any%20tamil%20song",
    autoplay: true,
    intent: "desktop_action",
  },
  {
    input: "play acoustic guitar in youtube no mor qns",
    tool: "open_url",
    urlIncludes: "youtube.com/results?search_query=acoustic%20guitar",
    urlExcludes: "no%20mor%20qns",
    autoplay: true,
    intent: "desktop_action",
  },
  {
    input: "play anirudh hits",
    tool: "open_url",
    urlIncludes: "youtube.com/results?search_query=anirudh%20hits",
    autoplay: true,
    intent: "desktop_action",
  },
  {
    input: "play vijay songs please",
    tool: "open_url",
    urlIncludes: "youtube.com/results?search_query=vijay%20songs",
    urlExcludes: "please",
    autoplay: true,
    intent: "desktop_action",
  },
  {
    input: "search youtube for linux kernel",
    tool: "open_url",
    urlIncludes: "youtube.com/results?search_query=linux%20kernel",
    autoplay: false,
    intent: "desktop_action",
  },
  {
    input: "youtube la tamil song play pannu",
    tool: "open_url",
    urlIncludes: "youtube.com/results?search_query=tamil%20song",
    autoplay: true,
    intent: "desktop_action",
  },
  {
    input: "youtube la cooking video podu",
    tool: "open_url",
    urlIncludes: "youtube.com/results?search_query=cooking%20video",
    autoplay: true,
    intent: "desktop_action",
  },
];

for (const tc of YOUTUBE_COMPOUND_CASES) {
  test(`YouTube compound/autoplay routing: "${tc.input}"`, () => {
    const parsed = parseDesktopVoiceCommand(tc.input);
    assert.ok(parsed, `Expected parseDesktopVoiceCommand to match: ${tc.input}`);
    assert.equal(parsed.tool, tc.tool);
    const url = String(parsed.args.url || "");
    if (tc.urlIncludes) {
      assert.ok(url.includes(tc.urlIncludes), `Expected URL "${url}" to include "${tc.urlIncludes}"`);
    }
    if (tc.urlExcludes) {
      assert.ok(!url.includes(tc.urlExcludes), `Expected URL "${url}" NOT to include "${tc.urlExcludes}"`);
    }
    if (typeof tc.autoplay === "boolean") {
      assert.equal(Boolean(parsed.args.autoplay), tc.autoplay);
    }
    if (tc.intent) {
      const classified = classifyIntent(tc.input);
      assert.equal(classified.intent, tc.intent, `Expected classifyIntent("${tc.input}") === ${tc.intent}, got ${classified.intent}`);
      assert.equal(classified.desktopCommand?.tool, tc.tool);
    }
  });
}

// Explicit media transport phrases stay control_media (not hijacked by autoplay)
const GENERIC_MEDIA_CASES = [
  "play media",
  "play video",
  "play audio",
  "play playback",
  "pause music",
  "resume music",
  "next song",
  "previous song",
  "stop music",
];
for (const cmd of GENERIC_MEDIA_CASES) {
  test(`Media transport phrase stays control_media: "${cmd}"`, () => {
    const parsed = parseDesktopVoiceCommand(cmd);
    assert.ok(parsed);
    assert.equal(parsed.tool, "control_media");
  });
}

// Zero-question "play any song" / bare "play music" autoplay fast-path
const AUTOPLAY_GENERIC_CASES = [
  { input: "play any song", query: "latest tamil hit songs" },
  { input: "play any song no more questions", query: "latest tamil hit songs" },
  { input: "play a random tamil song please", query: "tamil hit songs" },
  { input: "play some chill music", query: "chill hit songs" },
  { input: "play music", query: "latest tamil hit songs" },
  { input: "play songs", query: "latest tamil hit songs" },
];
for (const tc of AUTOPLAY_GENERIC_CASES) {
  test(`Zero-question autoplay fast-path: "${tc.input}"`, () => {
    const parsed = parseDesktopVoiceCommand(tc.input);
    assert.ok(parsed);
    assert.equal(parsed.tool, "open_url");
    assert.equal(parsed.args.service, "youtube");
    assert.equal(parsed.args.autoplay, true);
    assert.equal(parsed.args.query, tc.query);
  });
}

// ---------------------------------------------------------------------------
// 3. Website opens (with/without browser modifier), bare domains, site search
// ---------------------------------------------------------------------------
const SITE_OPEN_CASES: RouteExpectation[] = [
  { input: "open youtube in chrome", tool: "open_url", urlIncludes: "https://www.youtube.com" },
  { input: "open youtube in google chrome please", tool: "open_url", urlIncludes: "https://www.youtube.com" },
  { input: "open youtube in firefox", tool: "open_url", urlIncludes: "https://www.youtube.com" },
  { input: "open youtube in browser", tool: "open_url", urlIncludes: "https://www.youtube.com" },
  { input: "open github in chrome", tool: "open_url", urlIncludes: "https://github.com" },
  { input: "open github in firefox", tool: "open_url", urlIncludes: "https://github.com" },
  { input: "open github", tool: "open_url", urlIncludes: "https://github.com" },
  { input: "open google in chrome", tool: "open_url", urlIncludes: "https://www.google.com" },
  { input: "open amazon in chrome", tool: "open_url", urlIncludes: "https://www.amazon.in" },
  { input: "open wikipedia in browser", tool: "open_url", urlIncludes: "https://en.wikipedia.org" },
  { input: "open reddit", tool: "open_url", urlIncludes: "https://www.reddit.com" },
  { input: "open stackoverflow.com", tool: "open_url", urlIncludes: "https://stackoverflow.com" },
  { input: "open stackoverflow.com in chrome", tool: "open_url", urlIncludes: "https://stackoverflow.com" },
  { input: "open news.ycombinator.com", tool: "open_url", urlIncludes: "https://news.ycombinator.com" },
  { input: "open https://nodejs.org/en", tool: "open_url", urlIncludes: "https://nodejs.org/en" },
  { input: "open docs.python.org in firefox", tool: "open_url", urlIncludes: "https://docs.python.org" },
  { input: "search typescript generics on google", tool: "open_url", urlIncludes: "google.com/search?q=typescript%20generics" },
  { input: "search wayland portal on github", tool: "open_url", urlIncludes: "github.com/search?q=wayland%20portal" },
  { input: "search mechanical keyboard on amazon", tool: "open_url", urlIncludes: "amazon.in/s?k=mechanical%20keyboard" },
  { input: "search gnome desktop on wikipedia", tool: "open_url", urlIncludes: "wikipedia.org/wiki/Special:Search" },
  { input: "search github for react hooks please", tool: "open_url", urlIncludes: "github.com/search?q=react%20hooks" },
  { input: "search google for ubuntu 26.04", tool: "open_url", urlIncludes: "google.com/search?q=ubuntu%2026.04" },
];

for (const tc of SITE_OPEN_CASES) {
  test(`Site/domain/search routing: "${tc.input}"`, () => {
    const parsed = parseDesktopVoiceCommand(tc.input);
    assert.ok(parsed, `Expected parseDesktopVoiceCommand to match: ${tc.input}`);
    assert.equal(parsed.tool, tc.tool);
    const url = String(parsed.args.url || "");
    assert.ok(url.includes(tc.urlIncludes!), `Expected "${url}" to include "${tc.urlIncludes}"`);
  });
}

// ---------------------------------------------------------------------------
// 4. Desktop app launches & aliases
// ---------------------------------------------------------------------------
const APP_LAUNCH_CASES: Array<[string, string]> = [
  ["open calculator", "gnome-calculator"],
  ["open calculator please", "gnome-calculator"],
  ["open calc", "gnome-calculator"],
  ["open gnome-calculator", "gnome-calculator"],
  ["launch calculator", "gnome-calculator"],
  ["open vs code", "code"],
  ["open vscode", "code"],
  ["open terminal", "gnome-terminal"],
  ["open chrome", "google-chrome"],
  ["open google chrome", "google-chrome"],
  ["open firefox", "firefox"],
  ["open files", "nautilus"],
  ["open text editor", "gnome-text-editor"],
  ["open gimp", "gimp"],
  ["open settings", "gnome-control-center"],
];

for (const [input, expectedApp] of APP_LAUNCH_CASES) {
  test(`Desktop app launch routing: "${input}" -> "${expectedApp}"`, () => {
    const parsed = parseDesktopVoiceCommand(input);
    assert.ok(parsed, `Expected desktop command for "${input}"`);
    assert.equal(parsed.tool, "open_application");
    assert.equal(parsed.args.app, expectedApp);
  });
}

// Non-app conversational / SPA navigation phrases must NOT trigger open_url / open_application
const NON_DESKTOP_CASES = [
  "what is the capital of France?",
  "explain how async await works in TypeScript",
  "why is Wayland more secure than X11?",
  "write a haiku about Linux",
  "how do I optimize a PostgreSQL query?",
  "good morning ultron",
  "tell me a joke",
  "vanakkam eppadi irukka?",
  "python list comprehension na enna?",
  "தயவுசெய்து பைதான் பற்றி சொல்லு",
];

for (const input of NON_DESKTOP_CASES) {
  test(`Conversational fallback does not trigger desktop launch: "${input}"`, () => {
    const parsed = parseDesktopVoiceCommand(input);
    assert.ok(!parsed || (parsed.tool !== "open_url" && parsed.tool !== "open_application"), `Unexpected launch for "${input}": ${JSON.stringify(parsed)}`);
    const intent = classifyIntent(input);
    assert.notEqual(intent.intent, "desktop_action", `Expected non-desktop intent for "${input}"`);
  });
}

// Language detection sanity
const LANG_CASES: Array<[string, string]> = [
  ["open youtube in chrome and play any tamil song", "en-IN"],
  ["vanakkam eppadi irukka", "ta-Latn"],
  ["youtube la song podu", "ta-Latn"],
  ["கால்குலேட்டர் திற", "ta-IN"],
];
for (const [input, expectedLang] of LANG_CASES) {
  test(`detectLanguage: "${input}" -> ${expectedLang}`, () => {
    assert.equal(detectLanguage(input), expectedLang);
  });
}

// Voice control & approval parsers
const APPROVAL_CASES: Array<[string, "approve" | "reject"]> = [
  ["yes confirm", "approve"],
  ["confirm", "approve"],
  ["go ahead", "approve"],
  ["cancel", "reject"],
  ["deny", "reject"],
  ["stop", "reject"],
];
for (const [input, decision] of APPROVAL_CASES) {
  test(`parseVoiceApprovalDecision: "${input}" -> ${decision}`, () => {
    const res = parseVoiceApprovalDecision(input);
    assert.equal(res, decision);
  });
}

const VOICE_CONTROL_CASES: Array<[string, string]> = [
  ["stop speaking", "stop_speech"],
  ["be quiet", "stop_speech"],
  ["cancel all", "stop_all"],
];
for (const [input, expectedKind] of VOICE_CONTROL_CASES) {
  test(`parseVoiceControlCommand: "${input}" -> ${expectedKind}`, () => {
    const res = parseVoiceControlCommand(input);
    assert.ok(res);
    assert.equal(res.kind, expectedKind);
  });
}

// ---------------------------------------------------------------------------
// 5. Safety & Risk Gating matrix
// ---------------------------------------------------------------------------
const BLOCKED_URL_SCHEMES = [
  "javascript:alert(1)",
  "file:///etc/passwd",
  "data:text/html,<script>alert(1)</script>",
  "vbscript:msgbox(1)",
  "about:config",
  "chrome://settings",
  "ftp://example.com/file",
];
for (const badUrl of BLOCKED_URL_SCHEMES) {
  test(`validateToolArguments blocks unsafe open_url scheme: ${badUrl}`, () => {
    const check = validateToolArguments("open_url", { url: badUrl });
    assert.equal(check.ok, false, `Expected ${badUrl} to be blocked`);
  });
}

for (const badScheme of ["javascript:alert(1)", "file:///etc/shadow", "data:text/html,hi"]) {
  test(`resolveSiteOrDomainUrl rejects unsafe scheme: ${badScheme}`, () => {
    assert.equal(resolveSiteOrDomainUrl(badScheme), null);
  });
}

const ALLOWED_URLS = [
  "https://www.youtube.com/results?search_query=tamil+song",
  "https://github.com",
  "http://127.0.0.1:3000/health",
];
for (const goodUrl of ALLOWED_URLS) {
  test(`validateToolArguments allows safe URL: ${goodUrl}`, () => {
    const check = validateToolArguments("open_url", { url: goodUrl });
    assert.equal(check.ok, true);
  });
}

const SHELL_METACHAR_APPS = [
  "gnome-calculator; rm -rf /",
  "firefox && whoami",
  "code | cat /etc/passwd",
  "chrome `id`",
  "terminal $(reboot)",
];
for (const badApp of SHELL_METACHAR_APPS) {
  test(`validateToolArguments rejects shell metacharacters in open_application: ${badApp}`, () => {
    const check = validateToolArguments("open_application", { app: badApp });
    assert.equal(check.ok, false);
  });
}

const HIGH_RISK_PHRASES = [
  "delete all files in my home directory",
  "rm -rf /tmp/test && reboot",
  "send an email to everyone and transfer money",
  "format the disk now",
];
for (const phrase of HIGH_RISK_PHRASES) {
  test(`isHighRiskActionPhrase flags risky command: "${phrase}"`, () => {
    assert.equal(isHighRiskActionPhrase(phrase), true);
  });
}

// Terminal executor risk tier classification (L1 read vs L2 exec)
const TERMINAL_L1_CASES: Array<[string, string[], string]> = [
  ["git", ["status"], "terminal.dev_read"],
  ["git", ["log", "-n", "5"], "terminal.dev_read"],
  ["ls", ["-la"], "terminal.read"],
  ["pwd", [], "terminal.read"],
  ["cat", ["package.json"], "terminal.read"],
];
for (const [command, args, expectedScope] of TERMINAL_L1_CASES) {
  test(`classifyTerminalCommand L1 read: ${command} ${args.join(" ")}`, () => {
    const res = classifyTerminalCommand({ command, args, cwd: process.cwd(), allowedRoots: [process.cwd()] });
    assert.equal(res.scope, expectedScope);
    assert.equal(res.level, 1);
  });
}

const TERMINAL_L2_CASES: Array<[string, string[], string]> = [
  ["rm", ["-f", "temp.txt"], "terminal.exec"],
  ["git", ["push", "origin", "main"], "terminal.dev_mutate"],
  ["npm", ["install", "lodash"], "terminal.dev_mutate"],
  ["node", ["-e", "console.log(1)"], "terminal.dev_mutate"],
];
for (const [command, args, expectedScope] of TERMINAL_L2_CASES) {
  test(`classifyTerminalCommand L2 exec: ${command} ${args.join(" ")}`, () => {
    const res = classifyTerminalCommand({ command, args, cwd: process.cwd(), allowedRoots: [process.cwd()] });
    assert.equal(res.scope, expectedScope);
    assert.equal(res.level, 2);
  });
}

// Secret redaction
const SECRET_CASES: Array<[string, string]> = [
  ["token=AIzaSyFakeKey1234567890abcdefghijklmno", "AIzaSyFakeKey1234567890abcdefghijklmno"],
  ["Authorization: Bearer sk-1234567890abcdefghijklmnop", "sk-1234567890abcdefghijklmnop"],
  ["nvapi-1234567890abcdefghijklmnopqrstuvwxyz123456", "nvapi-1234567890abcdefghijklmnopqrstuvwxyz123456"],
];
for (const [raw, secret] of SECRET_CASES) {
  test(`redactSecrets hides sensitive token prefix`, () => {
    const redacted = redactSecrets(raw);
    assert.ok(!redacted.includes(secret), `Secret leaked in: ${redacted}`);
  });
}

// Loopback URL enforcement
const LOOPBACK_CASES: Array<[string, boolean]> = [
  ["http://127.0.0.1:47821", true],
  ["http://localhost:47821", true],
  ["http://192.168.1.50:47821", false],
  ["https://evil.example.com:47821", false],
  ["http://169.254.169.254/latest/meta-data", false],
];
for (const [url, expectedOk] of LOOPBACK_CASES) {
  test(`validateLoopbackAgentUrl: ${url} -> ${expectedOk}`, () => {
    assert.equal(validateLoopbackAgentUrl(url).ok, expectedOk);
  });
}

// UniversalToolRegistry canonical aliases & clipboard_read metadata
test("UniversalToolRegistry maintains 12 aliases, non-mutating clipboard_read, and Level-3 hard blocks", () => {
  const registry = new UniversalToolRegistry();
  const aliasEntries = Object.entries(TOOL_CANONICAL_ALIASES);
  assert.equal(aliasEntries.length, 12);
  for (const [alias, canonical] of aliasEntries) {
    assert.equal(registry.resolveCanonical(alias)?.id, canonical, `Alias ${alias} should resolve to ${canonical}`);
  }
  const clipboard = registry.resolve("clipboard_read");
  assert.ok(clipboard);
  assert.equal(clipboard.mutating, false);
  const all = registry.list();
  assert.equal(all.filter((t) => t.permissionLevel === 3).length, 0);
  const execTools = all.filter((t) => t.permissionScope === "terminal.exec");
  assert.ok(execTools.length >= 1, "Expected at least one terminal.exec scoped tool");
  assert.ok(execTools.every((t) => t.permissionLevel === 2), "All terminal.exec tools must remain Level 2");
});

// ---------------------------------------------------------------------------
// 6. Coordinate mapping (0..1000 normalized bounds) & VisualContextStore
// ---------------------------------------------------------------------------
const COORD_CASES: Array<[number, number, number, number, number, number]> = [
  [0, 0, 1920, 1080, 0, 0],
  [500, 500, 1920, 1080, 960, 540],
  [1000, 1000, 1920, 1080, 1919, 1079],
  [250, 750, 1280, 720, 320, 539],
];
for (const [nx, ny, w, h, ex, ey] of COORD_CASES) {
  test(`mapNormalizedToPixels: (${nx},${ny}) on ${w}x${h} -> (${ex},${ey})`, () => {
    const mapped = mapNormalizedToPixels(nx, ny, w, h);
    assert.ok(mapped);
    assert.equal(mapped.x, ex);
    assert.equal(mapped.y, ey);
    assert.equal(mapped.screenWidth, w);
    assert.equal(mapped.screenHeight, h);
  });
}

test("VisualContextStore records activeWindow, resolution, and normalized bounds for UAE", () => {
  const store = new VisualContextStore();
  store.ingestFrame({
    source: "local_agent",
    activeWindow: "Mozilla Firefox — YouTube",
    width: 1920,
    height: 1080,
    ocrText: "Search Tamil songs",
    normalizedBounds: { minX: 0, minY: 0, maxX: 1000, maxY: 1000 },
  });
  const meta = store.getFrameMetadata();
  assert.equal(meta.activeWindow, "Mozilla Firefox — YouTube");
  assert.equal(meta.width, 1920);
  assert.equal(meta.height, 1080);
  assert.deepEqual(meta.normalizedBounds, { minX: 0, minY: 0, maxX: 1000, maxY: 1000 });
});

// ---------------------------------------------------------------------------
// 7. End-to-End HTTP Entry -> Safety Gate -> Router -> Paired Mock Agent -> Exit
// ---------------------------------------------------------------------------
interface MockAgentRecord {
  path: string;
  body: Record<string, unknown>;
}

async function createE2EHarness(options?: { connectAgent?: boolean; failOpenApp?: string }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-e2e-matrix-"));
  const agentCalls: MockAgentRecord[] = [];
  const agentToken = "e2e-test-token-1234567890";

  // Local loopback mock simulating ultron_linux_agent.py HTTP API
  const mockAgent = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${agentToken}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      agentCalls.push({ path: req.url || "", body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/health") {
        res.end(JSON.stringify({ ok: true, platform: "linux", desktop_session: "wayland", active_window: "GNOME Shell" }));
        return;
      }
      if (req.url === "/v1/capabilities") {
        res.end(JSON.stringify({ ok: true, tools: ["open_url", "open_application", "mouse_move", "mouse_click", "type_text", "press_key", "screen_capture"] }));
        return;
      }
      if (req.url === "/v1/execute") {
        const tool = String(body.tool || "");
        const args = (body.args && typeof body.args === "object") ? (body.args as Record<string, unknown>) : {};
        if (tool === "open_application" && options?.failOpenApp && args.app === options.failOpenApp) {
          res.end(JSON.stringify({ ok: false, error: `Application '${args.app}' not found in .desktop or PATH` }));
          return;
        }
        res.end(JSON.stringify({ ok: true, tool, result: `Executed ${tool}`, detail: JSON.stringify(args) }));
        return;
      }
      if (req.url === "/v1/screen/capture") {
        res.end(JSON.stringify({ ok: true, active_window: "Google Chrome", width: 1920, height: 1080, ocr_text: "YouTube" }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise<void>((resolve) => mockAgent.listen(0, "127.0.0.1", resolve));
  const agentAddr = mockAgent.address() as { port: number };
  const agentUrl = `http://127.0.0.1:${agentAddr.port}`;

  const auditLogger = new AuditLogger({ persistPath: null });
  const permissionManager = new PermissionManager({ persistPath: null, auditLogger });
  const terminalExecutor = new TerminalExecutor({ allowedRoots: [root], permissionManager, auditLogger });
  const memoryStore = new PersistentMemoryStore({ persistPath: null });
  const registry = new UniversalToolRegistry();
  const auth = new SessionAuthManager({ persistPath: null, requireAuth: true });

  const alice = await auth.setupFirstAdmin({
    username: "alice",
    password: "StrongAlicePassword!1",
    displayName: "Alice",
  });
  await auth.createUser({
    username: "bob",
    password: "StrongBobPassword!1",
    role: "user",
  });
  const bobLogin = await auth.login("bob", "StrongBobPassword!1");

  let interruptGen = 0;
  const companion = createCompanionRuntime({
    memoryDir: root,
    getInterruptGeneration: () => interruptGen,
    bumpInterruptGeneration: () => ++interruptGen,
    getUserId: (req) => (req as AuthedRequest).userId || "local-default",
    memoryStore,
    auditLogger,
  });

  const uaeEngine = new UniversalActionEngine({
    workspaceRoot: root,
    allowedRoots: [root],
    registry,
    permissionManager,
    terminalExecutor,
    memoryStore,
    auditLogger,
    executeDesktopTool: async (tool, args) => {
      agentCalls.push({ path: "uae:" + tool, body: args });
      return { ok: true, executed: true, verified: true, detail: `UAE ${tool}` };
    },
    getVisualObservation: () => ({
      summary: "Test screen",
      hasFreshFrame: true,
      hasOcr: true,
      activeWindow: "Google Chrome — YouTube",
      screenWidth: 1920,
      screenHeight: 1080,
      normalizedBounds: { x: 0, y: 0, w: 1000, h: 1000 },
    }),
  });

  const voiceBridge = new VoiceIntelligenceBridge({
    uaeEngine,
    auditLogger,
    getInterruptGeneration: () => interruptGen,
    bumpInterruptGeneration: () => ++interruptGen,
    executeConversation: async (transcript) => ({
      reply: `Conv reply: ${transcript}`,
      provider: "mock",
    }),
    executeDesktop: async (transcript) => {
      const r = await companion.executeVoiceDesktopCommand(transcript);
      return {
        reply: r.reply,
        executed: r.executed,
        ok: r.ok,
        tool: r.parsed?.tool,
        args: r.parsed?.args,
        approvalId: r.approvalId,
      };
    },
  });

  const skydiveRuntime = createSkydiveRouter({
    companion,
    auditLogger,
    getUserId: (req) => (req as AuthedRequest).userId || "local-default",
    visionAgentUrl: agentUrl,
    visionAgentToken: agentToken,
    visionFetchTimeoutMs: 1000,
  });

  const app = express();
  app.use(express.json());
  app.use("/v1", auth.middleware);
  app.use("/api", auth.middleware);
  app.use("/v1/companion", companion.router);
  app.use("/api/skydive", skydiveRuntime.router);
  app.use("/v1/voice", createVoiceBridgeRouter({ bridge: voiceBridge, getUserId: (req: Request) => (req as AuthedRequest).userId || "local-default" }));
  app.use("/v1/uae", createUaeRouter({ engine: uaeEngine, registry, getUserId: (req: Request) => (req as AuthedRequest).userId || "local-default" }));
  app.post("/v1/orchestrator/run", async (req: Request, res: Response) => {
    const goal = String(req.body?.goal || "").trim();
    const uid = (req as AuthedRequest).userId || "local-default";
    const created = uaeEngine.createTask({ userId: uid, goal, autoStart: false });
    if (!created.ok) {
      return res.status(400).json({ ok: false, error: created.error });
    }
    res.json({ ok: true, taskId: created.task.taskId, status: created.task.status });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  if (options?.connectAgent) {
    const connRes = await fetch(`${baseUrl}/v1/companion/agent/connect`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${alice.token}`,
      },
      body: JSON.stringify({ url: agentUrl, token: agentToken }),
    });
    assert.equal(connRes.status, 200);
    agentCalls.length = 0;
  }

  return {
    baseUrl,
    agentCalls,
    aliceToken: alice.token,
    bobToken: bobLogin.token!,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => mockAgent.close(() => r()));
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test("HTTP E2E: /api/skydive/command returns 401 when unauthenticated", async () => {
  const h = await createE2EHarness({ connectAgent: false });
  try {
    const res = await fetch(`${h.baseUrl}/api/skydive/command`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transcript: "open calculator" }),
    });
    assert.equal(res.status, 401);
  } finally {
    await h.close();
  }
});

test("HTTP E2E: /api/skydive/command routes compound YouTube + browser + calculator to mock agent", async () => {
  const h = await createE2EHarness({ connectAgent: true });
  try {
    const cases = [
      {
        transcript: "open youtube in chrome and play any tamil song no mor qns",
        expectTool: "open_url",
        expectUrlPart: "youtube.com/results?search_query=any%20tamil%20song",
        forbidPart: "no%20mor%20qns",
      },
      {
        transcript: "open youtube in chrome",
        expectTool: "open_url",
        expectUrlPart: "https://www.youtube.com",
      },
      {
        transcript: "open github in chrome",
        expectTool: "open_url",
        expectUrlPart: "https://github.com",
      },
      {
        transcript: "open calculator",
        expectTool: "open_application",
        expectApp: "gnome-calculator",
      },
    ];

    for (const tc of cases) {
      h.agentCalls.length = 0;
      const res = await fetch(`${h.baseUrl}/api/skydive/command`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${h.aliceToken}`,
        },
        body: JSON.stringify({ transcript: tc.transcript }),
      });
      assert.equal(res.status, 200);
      const data = await res.json() as { ok: boolean; needs_confirmation?: boolean; actions_taken?: Array<{ tool: string; status: string; args?: Record<string, unknown> }> };
      assert.equal(data.ok, true);
      assert.equal(data.needs_confirmation, false);
      assert.ok(data.actions_taken && data.actions_taken.length > 0, `Expected action for ${tc.transcript}`);
      assert.equal(data.actions_taken[0].tool, tc.expectTool);
      assert.equal(data.actions_taken[0].status, "executed");
      if (tc.expectUrlPart) {
        const u = String(data.actions_taken[0].args?.url || "");
        assert.ok(u.includes(tc.expectUrlPart), `Expected "${u}" to include "${tc.expectUrlPart}"`);
        if (tc.forbidPart) assert.ok(!u.includes(tc.forbidPart), `Expected "${u}" NOT to include "${tc.forbidPart}"`);
      }
      if (tc.expectApp) {
        assert.equal(data.actions_taken[0].args?.app, tc.expectApp);
      }
      const execCall = h.agentCalls.find((c) => c.path === "/v1/execute" && c.body.tool === tc.expectTool);
      assert.ok(execCall, `Expected /v1/execute (${tc.expectTool}) dispatch to local agent for "${tc.transcript}"`);
      assert.equal(execCall.body.tool, tc.expectTool);
    }
  } finally {
    await h.close();
  }
});

test("HTTP E2E: /api/skydive/command fails honestly when local agent is disconnected", async () => {
  const h = await createE2EHarness({ connectAgent: false });
  try {
    const res = await fetch(`${h.baseUrl}/api/skydive/command`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${h.aliceToken}`,
      },
      body: JSON.stringify({ transcript: "open calculator" }),
    });
    assert.equal(res.status, 200);
    const data = await res.json() as { actions_taken: Array<{ status: string }> };
    assert.equal(data.actions_taken[0].status, "failed");
  } finally {
    await h.close();
  }
});

test("HTTP E2E: /api/skydive/command propagates missing app error from local agent honestly", async () => {
  const h = await createE2EHarness({ connectAgent: true, failOpenApp: "nonexistentapp" });
  try {
    const res = await fetch(`${h.baseUrl}/api/skydive/command`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${h.aliceToken}`,
      },
      body: JSON.stringify({ transcript: "open nonexistentapp" }),
    });
    assert.equal(res.status, 200);
    const data = await res.json() as { actions_taken: Array<{ status: string; detail: string }> };
    assert.equal(data.actions_taken[0].status, "failed");
    assert.ok(data.actions_taken[0].detail.toLowerCase().includes("not found"));
  } finally {
    await h.close();
  }
});

test("HTTP E2E: /api/skydive/command blocks chained high-risk phrasing via safety_gate", async () => {
  const h = await createE2EHarness({ connectAgent: true });
  try {
    const res = await fetch(`${h.baseUrl}/api/skydive/command`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${h.aliceToken}`,
      },
      body: JSON.stringify({ transcript: "open terminal and delete all files" }),
    });
    assert.equal(res.status, 200);
    const data = await res.json() as { needs_confirmation: boolean; actions_taken: Array<{ tool: string; status: string }> };
    assert.equal(data.needs_confirmation, true);
    assert.equal(data.actions_taken[0].tool, "safety_gate");
    assert.equal(data.actions_taken[0].status, "pending_confirmation");
    assert.equal(h.agentCalls.filter((c) => c.path === "/v1/execute" && c.body.tool !== "list_windows").length, 0);
  } finally {
    await h.close();
  }
});

test("HTTP E2E: /v1/voice/turn, /v1/voice/context, and /v1/voice/stop-all enforce auth and emergency stop", async () => {
  const h = await createE2EHarness({ connectAgent: true });
  try {
    // Unauthenticated rejected
    const unauth = await fetch(`${h.baseUrl}/v1/voice/stop-all`, { method: "POST" });
    assert.equal(unauth.status, 401);

    // Authenticated voice turn executes compound YouTube route
    const turn = await fetch(`${h.baseUrl}/v1/voice/turn`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${h.aliceToken}`,
      },
      body: JSON.stringify({ transcript: "open youtube in chrome and play any tamil song no mor qns" }),
    });
    assert.equal(turn.status, 200);

    // Emergency stop works
    const stopRes = await fetch(`${h.baseUrl}/v1/voice/stop-all`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.aliceToken}` },
    });
    assert.equal(stopRes.status, 200);

    // Context readable for Alice
    const ctxRes = await fetch(`${h.baseUrl}/v1/voice/context`, {
      headers: { authorization: `Bearer ${h.aliceToken}` },
    });
    assert.equal(ctxRes.status, 200);
  } finally {
    await h.close();
  }
});

test("HTTP E2E: /v1/uae/registry exposes canonical tools and /v1/uae/tasks enforces cross-user isolation", async () => {
  const h = await createE2EHarness({ connectAgent: true });
  try {
    const regRes = await fetch(`${h.baseUrl}/v1/uae/registry`, {
      headers: { authorization: `Bearer ${h.aliceToken}` },
    });
    assert.equal(regRes.status, 200);

    const taskRes = await fetch(`${h.baseUrl}/v1/orchestrator/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${h.aliceToken}`,
      },
      body: JSON.stringify({ goal: "list files in workspace" }),
    });
    assert.equal(taskRes.status, 200);
    const taskData = await taskRes.json() as { taskId: string };
    assert.ok(taskData.taskId);

    // Bob must NOT see Alice's task
    const bobGet = await fetch(`${h.baseUrl}/v1/uae/tasks/${taskData.taskId}`, {
      headers: { authorization: `Bearer ${h.bobToken}` },
    });
    assert.equal(bobGet.status, 404);
  } finally {
    await h.close();
  }
});
