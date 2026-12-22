import assert from "node:assert/strict";
import test from "node:test";
import { classifyIntent, detectAutonomousScreenContext } from "./intentRouter.ts";
import { classifyActionRiskTier, validateToolArguments } from "./safety.ts";
import { parseDesktopVoiceCommand } from "./voiceCommandRouter.ts";
import { createCompanionRuntime } from "./companionRouter.ts";
import {
  matchesWakePhrase,
  resolveWakeWordState,
  stripWakePhrase,
} from "../frontend/src/lib/wakeWord.ts";

test("Wake-word matching, stripping, state transitions, and Escx2 reset", async () => {
  assert.equal(matchesWakePhrase("Hey Ultron, what time is it?"), true);
  assert.equal(matchesWakePhrase("Ultron open Firefox"), true);
  assert.equal(matchesWakePhrase("Open Firefox now"), false);

  assert.equal(stripWakePhrase("Hey Ultron, check battery"), "check battery");
  assert.equal(stripWakePhrase("Ultron"), "");

  assert.equal(
    resolveWakeWordState({
      enabled: false,
      awakeUntil: Date.now() + 10_000,
      browserSpeechSupported: true,
    }),
    "off",
  );
  assert.equal(
    resolveWakeWordState({
      enabled: true,
      awakeUntil: 0,
      now: 1_000,
      browserSpeechSupported: true,
    }),
    "listening_wake",
  );
  assert.equal(
    resolveWakeWordState({
      enabled: true,
      awakeUntil: 20_000,
      now: 5_000,
      browserSpeechSupported: true,
    }),
    "awake",
  );
  assert.equal(
    resolveWakeWordState({
      enabled: true,
      awakeUntil: 0,
      now: 1_000,
      browserSpeechSupported: false,
      agentEngineAvailable: false,
    }),
    "unavailable",
  );

  let gen = 1;
  const runtime = createCompanionRuntime({
    getInterruptGeneration: () => gen,
    bumpInterruptGeneration: () => ++gen,
    recordUltronAction: () => {},
  });

  // Fallback wake-word status before toggle
  const s0 = await runtime.getWakeWordStatus();
  assert.equal(s0.state, "off");

  // Emergency stop resets generation & keeps wake word off
  const stopped = await runtime.triggerGlobalStop("Escx2 test");
  assert.equal(stopped.ok, true);
  const s1 = await runtime.getWakeWordStatus();
  assert.equal(s1.state, "off");
});

test("Autonomous screen context triggers on EN, Tamil, and Tanglish deictic queries while preserving ambiguous intent", async () => {
  for (const phrase of [
    "What's this error?",
    "Fix this",
    "Idhu enna?",
    "Screen-la enna irukku?",
    "இது என்ன பிழை?",
    "இதை சரி பண்ணு",
    "Click the button",
  ]) {
    const ctx = detectAutonomousScreenContext(phrase);
    assert.equal(ctx.triggered, true, `Expected autonomous trigger for "${phrase}"`);
  }

  // Existing ambiguous contract must stay intact when calling classifyIntent directly
  const clickBtn = classifyIntent("click the button");
  assert.equal(clickBtn.intent, "ambiguous");
  assert.equal(clickBtn.category, "CLARIFICATION_REQUIRED");

  // Bounded autonomous loop: strictly caps at 3 steps & pauses immediately on approval step
  let gen = 1;
  const runtime = createCompanionRuntime({
    getInterruptGeneration: () => gen,
    bumpInterruptGeneration: () => ++gen,
    recordUltronAction: () => {},
  });

  const loopPaused = await runtime.runAutonomousScreenLoop({
    prompt: "Close Firefox after checking screen",
    plannedStep: { tool: "close_app", args: { app: "firefox" } },
    maxSteps: 99,
  });
  assert.equal(loopPaused.maxSteps, 3);
  assert.equal(loopPaused.stoppedAtStep, 2);
  assert.equal(loopPaused.pausedForApproval, true);
  assert.ok(loopPaused.approvalId);
  assert.equal(loopPaused.steps[0].phase, "observe");
  assert.equal(loopPaused.steps[1].phase, "act");
});

test("Release 12 Linux hardware & system commands parse cleanly and enforce strict safety tiers", () => {
  const cases: Array<{
    phrase: string;
    tool: string;
    expectedTier: "auto" | "approval";
    expectedArgs?: Record<string, unknown>;
  }> = [
    { phrase: "Check CPU and battery usage", tool: "get_system_stats", expectedTier: "auto" },
    { phrase: "Battery evalo irukku?", tool: "get_system_stats", expectedTier: "auto" },
    { phrase: "பேட்டரி எவ்வளவு இருக்கு?", tool: "get_system_stats", expectedTier: "auto" },
    { phrase: "Set volume to 50%", tool: "set_volume", expectedTier: "auto", expectedArgs: { level: 50 } },
    { phrase: "Sound 40 percent vai", tool: "set_volume", expectedTier: "auto", expectedArgs: { level: 40 } },
    { phrase: "சத்தம் குறை", tool: "control_media", expectedTier: "auto" },
    { phrase: "Mute audio", tool: "control_media", expectedTier: "auto" },
    { phrase: "Check Wi-Fi status", tool: "get_network_status", expectedTier: "auto" },
    { phrase: "Turn off Wi-Fi", tool: "toggle_wifi", expectedTier: "approval", expectedArgs: { enabled: false } },
    { phrase: "Wifi on pannu", tool: "toggle_wifi", expectedTier: "approval", expectedArgs: { enabled: true } },
    { phrase: "Turn on Bluetooth", tool: "toggle_bluetooth", expectedTier: "approval", expectedArgs: { enabled: true } },
    { phrase: "Close Firefox", tool: "close_app", expectedTier: "approval", expectedArgs: { app: "firefox" } },
    { phrase: "Suspend the laptop", tool: "system_power", expectedTier: "approval", expectedArgs: { action: "suspend" } },
    { phrase: "Reboot system", tool: "system_power", expectedTier: "approval", expectedArgs: { action: "reboot" } },
    { phrase: "Shut down PC", tool: "system_power", expectedTier: "approval", expectedArgs: { action: "shutdown" } },
    { phrase: "Lock screen", tool: "lock_screen", expectedTier: "approval" },
  ];

  for (const c of cases) {
    const parsed = parseDesktopVoiceCommand(c.phrase);
    assert.ok(parsed, `Expected parsed command for "${c.phrase}"`);
    assert.equal(parsed.tool, c.tool, c.phrase);
    assert.equal(parsed.riskTier, c.expectedTier, c.phrase);
    if (c.expectedArgs) {
      assert.deepEqual(parsed.args, c.expectedArgs, c.phrase);
    }
    const tier = classifyActionRiskTier(parsed.tool, parsed.args);
    assert.equal(tier.tier, c.expectedTier, `Tier mismatch for ${c.tool}`);
  }

  // Protected process & bad values blocked by validation
  assert.equal(validateToolArguments("close_app", { app: "systemd" }).ok, false);
  assert.equal(validateToolArguments("set_volume", { level: 120 }).ok, false);
  assert.equal(validateToolArguments("system_power", { action: "format" }).ok, false);
  assert.equal(validateToolArguments("clipboard_read", {}).ok, true);
  assert.equal(validateToolArguments("clipboard_write", { text: "hello" }).ok, true);
});
