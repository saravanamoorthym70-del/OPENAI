import assert from "node:assert/strict";
import test from "node:test";
import { classifyIntent, detectLanguage } from "./intentRouter.ts";

test("NORMAL_CONVERSATION: ordinary greetings, general questions, and technical queries route cleanly", () => {
  for (const phrase of [
    "Hi.",
    "Hello",
    "Hey there",
    "How are you?",
    "What is happening?",
    "Explain machine learning.",
    "Help me debug my Python code.",
    "Why does asyncio raise RuntimeError?",
    "வணக்கம்",
    "Enna nadakkuthu?",
  ]) {
    const res = classifyIntent(phrase);
    assert.equal(res.intent, "conversation", `Expected conversation for "${phrase}", got ${res.intent}`);
    assert.equal(res.category, "NORMAL_CONVERSATION");
    assert.ok(res.confidence >= 0.7, `Low confidence for "${phrase}": ${res.confidence}`);
  }
});

test("DESKTOP_ACTION: English, Tamil, and Tanglish desktop commands match allowlisted tools", () => {
  const cases: Array<[string, string, Record<string, unknown>]> = [
    ["Open Firefox.", "open_application", { app: "firefox" }],
    ["Open VS Code.", "open_application", { app: "code" }],
    ["Move the mouse to the center.", "move_mouse", { position: "center", label: "screen center" }],
    ["Move mouse right 60px.", "move_mouse", { relative: true, dx: 60, dy: 0, label: "right 60px" }],
    ["Click here.", "click_element", { atCurrentPointer: true, target: "current pointer" }],
    ["Type hello.", "type_text", { text: "hello" }],
    ["Scroll down.", "scroll_screen", { direction: "down", amount: 3 }],
    ["Increase brightness by 10%.", "set_brightness_relative", { direction: "increase", amount: 10 }],
    ["Lock the screen.", "lock_screen", {}],
    ["பயர்பாக்ஸ் திற.", "open_application", { app: "firefox" }],
    ["மவுஸை நடுவில் நகர்த்து.", "move_mouse", { position: "center", label: "screen center" }],
    ["இங்கே கிளிக் செய்.", "click_element", { atCurrentPointer: true, target: "current pointer" }],
    ["Firefox open pannu.", "open_application", { app: "firefox" }],
    ["Mouse ah center ku move pannu.", "move_mouse", { position: "center", label: "screen center" }],
    ["Inga click pannu.", "click_element", { atCurrentPointer: true, target: "current pointer" }],
  ];

  for (const [phrase, tool, expectedArgs] of cases) {
    const res = classifyIntent(phrase);
    assert.equal(res.intent, "desktop_action", `Expected desktop_action for "${phrase}", got ${res.intent}`);
    assert.equal(res.category, "DESKTOP_ACTION");
    assert.ok(res.desktopCommand, `Missing desktopCommand for "${phrase}"`);
    assert.equal(res.desktopCommand.tool, tool, phrase);
    assert.deepEqual(res.desktopCommand.args, expectedArgs, phrase);
  }
});

test("SCREEN_UNDERSTANDING: English, Tamil, and Tanglish screen questions route properly", () => {
  for (const phrase of [
    "What is on my screen?",
    "Screen la enna irukku?",
    "ஸ்கிரீன்ல என்ன இருக்கு?",
    "Read the errors on my screen.",
    "Explain this window.",
  ]) {
    const res = classifyIntent(phrase);
    assert.equal(res.intent, "screen_understanding", `Expected screen_understanding for "${phrase}", got ${res.intent}`);
    assert.equal(res.category, "SCREEN_UNDERSTANDING");
    assert.ok(res.screenPrompt);
  }
});

test("WEB_RESEARCH: English, Tamil, and Tanglish live web/news queries route to web_research", () => {
  for (const phrase of [
    "Search the web for Node 22 release notes.",
    "Latest news about Linux kernel 6.14",
    "Who won the last Super Bowl?",
    "Web la search pannu React 19",
    "இணையத்தில் தமிழ் செய்தி தேடு",
  ]) {
    const res = classifyIntent(phrase);
    assert.equal(res.intent, "web_research", `Expected web_research for "${phrase}", got ${res.intent}`);
    assert.equal(res.category, "WEB_RESEARCH");
    assert.ok(res.researchQuery);
  }
});

test("DEVELOPER_TASK: repo inspection, git status, lint/build/test requests route to developer_task", () => {
  for (const [phrase, action] of [
    ["Check git status", "git_status"],
    ["Run the lint check", "run_lint"],
    ["Run the test suite", "run_tests"],
    ["Run the build", "run_build"],
    ["Inspect server.ts", "inspect_repo"],
    ["Repo check pannu", "inspect_repo"],
  ] as const) {
    const res = classifyIntent(phrase);
    assert.equal(res.intent, "developer_task", `Expected developer_task for "${phrase}", got ${res.intent}`);
    assert.equal(res.category, "DEVELOPER_TASK");
    assert.equal(res.developerAction, action);
  }
});

test("MULTI_STEP_TASK: mixed multi-step requests route to mixed_task with ordered planSteps", () => {
  const browserSearch = classifyIntent("Open Firefox and search for Python tutorials.");
  assert.equal(browserSearch.intent, "mixed_task");
  assert.equal(browserSearch.category, "MULTI_STEP_TASK");
  assert.ok(browserSearch.planSteps && browserSearch.planSteps.length >= 2);
  assert.ok(browserSearch.desktopCommand);

  const vscodeExplain = classifyIntent("Open VS Code, open my project, and explain the error.");
  assert.equal(vscodeExplain.intent, "mixed_task");
  assert.equal(vscodeExplain.category, "MULTI_STEP_TASK");
  assert.ok(vscodeExplain.planSteps && vscodeExplain.planSteps.some((s) => s.kind === "desktop"));
  assert.ok(vscodeExplain.planSteps && vscodeExplain.planSteps.some((s) => s.kind === "ai"));

  const screenAdvice = classifyIntent("Read the current screen and tell me what I should do next.");
  assert.equal(screenAdvice.intent, "mixed_task");
  assert.equal(screenAdvice.category, "MULTI_STEP_TASK");

  const researchSum = classifyIntent("Research Tauri 2 security and summarize the highlights.");
  assert.equal(researchSum.intent, "mixed_task");
  assert.equal(researchSum.category, "MULTI_STEP_TASK");
  assert.ok(researchSum.researchQuery);
});

test("CLARIFICATION_REQUIRED: bare/referential commands ask for clarification instead of executing blindly", () => {
  for (const phrase of ["start", "do it", "click it", "fix that", "click the button", ""]) {
    const res = classifyIntent(phrase);
    assert.equal(res.intent, "ambiguous", `Expected ambiguous for "${phrase}", got ${res.intent}`);
    assert.equal(res.category, "CLARIFICATION_REQUIRED");
    assert.ok(res.confidence < 0.65);
    assert.ok(res.clarificationPrompt && res.clarificationPrompt.length > 5);
  }
});

test("Language detection distinguishes English, Tamil script, and Tanglish", () => {
  assert.equal(classifyIntent("Explain machine learning.").language, "en-IN");
  assert.equal(classifyIntent("பயர்பாக்ஸ் திற.").language, "ta-IN");
  assert.equal(classifyIntent("Firefox open pannu.").language, "ta-Latn");
});

test("YOUTUBE DESKTOP_ACTION: play/open/search YouTube phrases map to open_url without falling back to conversation", () => {
  const cases: Array<[string, string, string]> = [
    [
      "play a tamil song aeroplane from scene in youtube",
      "https://www.youtube.com/results?search_query=a%20tamil%20song%20aeroplane%20from%20scene",
      "a tamil song aeroplane from scene",
    ],
    [
      "open youtube and search AR Rahman hits",
      "https://www.youtube.com/results?search_query=AR%20Rahman%20hits",
      "AR Rahman hits",
    ],
    [
      "open youtube and play lofi beats",
      "https://www.youtube.com/results?search_query=lofi%20beats",
      "lofi beats",
    ],
    [
      "search python asyncio on youtube",
      "https://www.youtube.com/results?search_query=python%20asyncio",
      "python asyncio",
    ],
    [
      "youtube la rowdy baby play pannu",
      "https://www.youtube.com/results?search_query=rowdy%20baby",
      "rowdy baby",
    ],
  ];

  for (const [phrase, expectedUrl, expectedQuery] of cases) {
    const res = classifyIntent(phrase);
    assert.equal(res.intent, "desktop_action", `Expected desktop_action for "${phrase}", got ${res.intent}`);
    assert.equal(res.category, "DESKTOP_ACTION");
    assert.ok(res.desktopCommand);
    assert.equal(res.desktopCommand.tool, "open_url");
    assert.equal(res.desktopCommand.args.url, expectedUrl);
    assert.equal(res.desktopCommand.args.query, expectedQuery);
  }

  const bareYoutube = classifyIntent("open youtube");
  assert.equal(bareYoutube.intent, "desktop_action");
  assert.equal(bareYoutube.desktopCommand?.tool, "open_url");
  assert.equal(bareYoutube.desktopCommand?.args.url, "https://www.youtube.com/");
});

test("Short confirmations ('yes', 'yeah', 'ok', 'aamam') route to pending proposed action when prior turn proposed one", () => {
  const proposal =
    "Would you like me to open your default browser to YouTube and search for 'aeroplane from scene'?";

  for (const reply of ["yes", "yeah", "ok", "aamam"]) {
    const res = classifyIntent(reply, {
      previousAssistantMessage: proposal,
      previousUserMessage: "play a tamil song aeroplane from scene in youtube",
    });
    assert.equal(res.intent, "desktop_action", `Expected desktop_action for "${reply}"`);
    assert.equal(res.category, "DESKTOP_ACTION");
    assert.equal(res.desktopCommand?.tool, "open_url");
    assert.ok(String(res.desktopCommand?.args.url || "").startsWith("https://www.youtube.com/results?search_query="));

    // Without prior proposal or pending command, bare confirmation remains ordinary conversation
    const bare = classifyIntent(reply);
    assert.equal(bare.intent, "conversation", `Expected bare "${reply}" without proposal to remain conversation`);
  }
});

test("detectLanguage distinguishes English, Tamil, Tanglish, and avoids English false positives", () => {
  assert.equal(detectLanguage("Open Chrome and search for Python docs"), "en-IN");
  assert.equal(detectLanguage("வணக்கம், Chrome திற"), "ta-IN");
  assert.equal(detectLanguage("Indha window close pannu"), "ta-Latn");
  assert.equal(detectLanguage("Konjam slow ah pesu"), "ta-Latn");
  assert.equal(detectLanguage("Illa, adha panna vendam"), "ta-Latn");
  assert.equal(detectLanguage("screen la enna error irukku"), "ta-Latn");
  // Stickiness: short neutral acknowledgment preserves prior Tamil/Tanglish context
  assert.equal(detectLanguage("ok", "ta-Latn"), "ta-Latn");
  assert.equal(detectLanguage("ok", "ta-IN"), "ta-IN");
  assert.equal(detectLanguage("ok", "en-IN"), "en-IN");
});

