import test from "node:test";
import assert from "node:assert/strict";
import {
  DesktopSessionManager,
  VisualContextStore,
  buildDeterministicDesktopSteps,
  resolveSemanticElement,
} from "./desktopEngine.ts";
import { ALLOWLISTED_TOOLS, validateToolArguments } from "./safety.ts";

test("DesktopSessionManager transitions cleanly across all 10 session states", () => {
  const mgr = new DesktopSessionManager();

  // 1. disconnected
  assert.equal(mgr.getSessionSnapshot(false).state, "disconnected");
  assert.equal(mgr.getSessionSnapshot(false).canSeeScreen, false);
  assert.equal(mgr.getSessionSnapshot(false).canControlDesktop, false);

  // 2. connecting
  mgr.setSessionState("connecting");
  assert.equal(mgr.getSessionSnapshot(false).state, "connecting");

  // 3. connected (when local agent paired)
  mgr.setSessionState("connected");
  assert.equal(mgr.getSessionSnapshot(true).state, "connected");
  assert.equal(mgr.getSessionSnapshot(true).canControlDesktop, true);

  // 4. permission_required
  mgr.setSessionState("permission_required");
  assert.equal(mgr.getSessionSnapshot(true).state, "permission_required");

  // 5. screen_sharing_active (after permission + frame)
  mgr.setScreenPermission(true, true);
  mgr.visual.ingestFrame({ imageDataUrl: "data:image/jpeg;base64,AAAA", source: "browser", mode: "full" });
  mgr.setSessionState("screen_sharing_active");
  const sharingSnap = mgr.getSessionSnapshot(true);
  assert.equal(sharingSnap.state, "screen_sharing_active");
  assert.equal(sharingSnap.canSeeScreen, true);
  assert.equal(sharingSnap.geminiVisionAuthorized, true);

  // 6. processing
  mgr.setSessionState("processing");
  assert.equal(mgr.getSessionSnapshot(true).state, "processing");

  // 7. executing_action
  mgr.setSessionState("executing_action");
  assert.equal(mgr.getSessionSnapshot(true).state, "executing_action");

  // 8. paused (manual takeover disables desktop control immediately)
  mgr.pauseForManualTakeover("User moved mouse");
  const pausedSnap = mgr.getSessionSnapshot(true);
  assert.equal(pausedSnap.state, "paused");
  assert.equal(pausedSnap.canControlDesktop, false);
  assert.equal(pausedSnap.pausedReason, "User moved mouse");

  // 9. stopped
  mgr.cancelAll("Emergency stop");
  assert.equal(mgr.getSessionSnapshot(true).state, "stopped");
  assert.equal(mgr.getSessionSnapshot(true).canControlDesktop, false);

  // 10. error
  mgr.setSessionState("error", { error: "Portal unavailable" });
  const errSnap = mgr.getSessionSnapshot(false);
  assert.equal(errSnap.state, "error");
  assert.equal(errSnap.lastError, "Portal unavailable");
});

test("Screen permission denial and endSession release ephemeral frame memory and revoke Gemini Vision", () => {
  const mgr = new DesktopSessionManager();
  mgr.setScreenPermission(true, true);
  mgr.visual.ingestFrame({
    imageDataUrl: "data:image/jpeg;base64,SECRET_FRAME",
    source: "browser",
    ocrText: "Visible confidential text",
  });
  assert.equal(mgr.isGeminiVisionAuthorized(), true);
  assert.ok(mgr.visual.getLatestFrame());

  // Deny permission -> immediately wipes RAM and revokes Gemini authorization
  mgr.setScreenPermission(false);
  assert.equal(mgr.isGeminiVisionAuthorized(), false);
  assert.equal(mgr.visual.getLatestFrame(), null);
  assert.equal(mgr.visual.getOcrText(), "");

  // Cannot enable Gemini vision without screen permission
  mgr.setGeminiVisionAuthorized(true);
  assert.equal(mgr.isGeminiVisionAuthorized(), false);

  // End session resets everything
  mgr.setScreenPermission(true, true);
  mgr.setCaptureInterval(5);
  mgr.endSession();
  const snap = mgr.getSessionSnapshot(false);
  assert.equal(snap.state, "disconnected");
  assert.equal(snap.captureIntervalSec, 0);
  assert.equal(snap.canSeeScreen, false);
  assert.equal(mgr.visual.getLatestFrame(), null);
});

test("VisualContextStore deduplicates identical frames via SHA-256 and detects stale frames", () => {
  const store = new VisualContextStore();
  store.maxAgeMs = 10_000;

  const t0 = 1_000_000;
  const first = store.ingestFrame({
    imageDataUrl: "data:image/jpeg;base64,FRAME_ONE",
    source: "browser",
    now: t0,
  });
  assert.equal(first.changed, true);
  assert.equal(first.skipped, false);
  assert.equal(store.getStats(t0).processedFrames, 1);
  assert.equal(store.getStats(t0).skippedIdenticalFrames, 0);

  // Identical frame should be skipped
  const second = store.ingestFrame({
    imageDataUrl: "data:image/jpeg;base64,FRAME_ONE",
    source: "browser",
    now: t0 + 2_000,
  });
  assert.equal(second.changed, false);
  assert.equal(second.skipped, true);
  assert.equal(store.getStats(t0 + 2_000).processedFrames, 1);
  assert.equal(store.getStats(t0 + 2_000).skippedIdenticalFrames, 1);
  assert.equal(store.isFresh(t0 + 5_000), true);

  // After maxAgeMs, frame is stale
  assert.equal(store.isFresh(t0 + 15_000), false);
});

test("4-tier Semantic Element Targeting prioritizes AT-SPI > App Semantic > OCR/Vision > Coordinate fallback", () => {
  // Tier 1 AT-SPI wins over OCR/Vision
  const atspiWin = resolveSemanticElement({
    query: "Save",
    role: "push button",
    intendedAction: "click",
    accessibilityNodes: [{ app: "gedit", name: "Save", role: "push button", x: 120, y: 48 }],
    appSemanticNodes: [],
    visionControls: [{ label: "Save", tier: "ocr_visual", x: 122, y: 50 }],
  });
  assert.equal(atspiWin.found, true);
  assert.equal(atspiWin.tier, "accessibility_tree");
  assert.ok(atspiWin.confidence >= 0.9);
  assert.equal(atspiWin.needsClarification, false);

  // Tier 2 App Semantic wins when AT-SPI has no match
  const appSemanticWin = resolveSemanticElement({
    query: "Settings",
    intendedAction: "inspect",
    accessibilityNodes: [],
    appSemanticNodes: [{ label: "Settings", role: "menuitem", tier: "app_semantic", x: 40, y: 80 }],
    visionControls: [],
  });
  assert.equal(appSemanticWin.found, true);
  assert.equal(appSemanticWin.tier, "app_semantic");
  assert.equal(appSemanticWin.safe, true);

  // Tier 3 OCR fallback
  const ocrWin = resolveSemanticElement({
    query: "Export PDF",
    intendedAction: "click",
    accessibilityNodes: [],
    appSemanticNodes: [],
    visionControls: [],
    ocrText: "File Edit View\nExport PDF\nClose",
  });
  assert.equal(ocrWin.found, true);
  assert.equal(ocrWin.tier, "ocr_visual");

  // Tier 4 Coordinate fallback MUST require clarification due to low confidence
  const coordFallback = resolveSemanticElement({
    query: "Unlabeled icon",
    intendedAction: "click",
    accessibilityNodes: [],
    appSemanticNodes: [],
    visionControls: [],
    fallbackCoordinates: { x: 450, y: 310 },
  });
  assert.equal(coordFallback.found, true);
  assert.equal(coordFallback.tier, "coordinate_fallback");
  assert.equal(coordFallback.needsClarification, true);
  assert.equal(coordFallback.requiresApproval, true);
  assert.ok(coordFallback.clarificationPrompt);

  // Sensitive target (Delete) is marked unsafe & requires approval even with high AT-SPI confidence
  const sensitiveMatch = resolveSemanticElement({
    query: "Delete project",
    intendedAction: "click",
    accessibilityNodes: [{ app: "Files", name: "Delete project", role: "push button" }],
    appSemanticNodes: [],
    visionControls: [],
  });
  assert.equal(sensitiveMatch.found, true);
  assert.equal(sensitiveMatch.safe, false);
  assert.equal(sensitiveMatch.requiresApproval, true);
});

test("Task state machine handles planning, manual takeover pause, and full cancellation", () => {
  const mgr = new DesktopSessionManager();
  const steps = buildDeterministicDesktopSteps("Open the browser and search for my project documentation.");
  assert.ok(steps.length >= 3);
  assert.equal(steps[0].tool, "get_desktop_status");
  assert.equal(steps[1].tool, "open_application");

  const started = mgr.startTask("Open browser and search docs", steps, "deterministic");
  assert.equal(started.state, "PLANNING");
  assert.equal(started.steps.length, steps.length);

  mgr.updateTaskState({ state: "EXECUTING" });
  mgr.pauseForManualTakeover("User pressed keyboard");
  assert.equal(mgr.getSessionSnapshot(true).state, "paused");
  assert.ok(mgr.getTaskSnapshot().verificationStatus.includes("Paused"));

  mgr.cancelAll("User pressed Stop");
  const cancelled = mgr.getTaskSnapshot();
  assert.equal(cancelled.state, "CANCELLED");
  assert.ok(cancelled.steps.every((s) => s.status === "cancelled"));
});

test("All 18 Phase 2 structured computer-use tools exist in registry and strictly validate arguments", () => {
  const requiredTools = [
    "get_desktop_status",
    "capture_screen",
    "inspect_accessibility_tree",
    "find_visible_element",
    "open_application",
    "open_document",
    "click_element",
    "double_click_element",
    "right_click_element",
    "type_text",
    "press_key",
    "scroll_screen",
    "read_clipboard",
    "write_clipboard",
    "control_media",
    "set_brightness",
    "lock_screen",
    "cancel_current_action",
  ];

  for (const name of requiredTools) {
    assert.ok(ALLOWLISTED_TOOLS[name], `Missing Phase 2 tool in registry: ${name}`);
    assert.ok(ALLOWLISTED_TOOLS[name].timeoutMs > 0, `Tool ${name} missing timeoutMs`);
  }

  // Unrestricted shell execution must NEVER be exposed
  assert.equal(ALLOWLISTED_TOOLS["run_shell"], undefined);
  assert.equal(ALLOWLISTED_TOOLS["exec"], undefined);

  // Strict argument validation checks
  assert.equal(validateToolArguments("find_visible_element", { query: "Save" }).ok, true);
  assert.equal(validateToolArguments("find_visible_element", { query: "" }).ok, false);
  assert.equal(validateToolArguments("click_element", { target: "Save button", confidence: 0.9 }).ok, true);
  assert.equal(validateToolArguments("click_element", {}).ok, false);
  assert.equal(validateToolArguments("click_element", { x: -5, y: 10 }).ok, false);
  assert.equal(validateToolArguments("scroll_screen", { direction: "down", amount: 5 }).ok, true);
  assert.equal(validateToolArguments("scroll_screen", { direction: "sideways", amount: 5 }).ok, false);
  assert.equal(validateToolArguments("press_key", { keys: ["Ctrl", "l"] }).ok, true);
  assert.equal(validateToolArguments("press_key", { keys: ["Ctrl; rm -rf /"] }).ok, false);
  assert.equal(validateToolArguments("type_text", { text: "hello world" }).ok, true);
  assert.equal(validateToolArguments("type_text", { text: "" }).ok, false);
  assert.equal(validateToolArguments("control_media", { action: "play-pause" }).ok, true);
  assert.equal(validateToolArguments("control_media", { action: "hack" }).ok, false);
  assert.equal(validateToolArguments("open_application", { app: "firefox" }).ok, true);
  assert.equal(validateToolArguments("open_application", { app: "firefox; whoami" }).ok, false);
});
