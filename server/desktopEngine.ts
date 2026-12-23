import crypto from "node:crypto";
import { ALLOWLISTED_TOOLS, redactSecrets, type RiskLevel } from "./safety.ts";

export type DesktopSessionState =
  | "disconnected"
  | "connecting"
  | "permission_required"
  | "connected"
  | "screen_sharing_active"
  | "processing"
  | "executing_action"
  | "paused"
  | "stopped"
  | "error";

export type TaskState =
  | "IDLE"
  | "UNDERSTANDING"
  | "PLANNING"
  | "AWAITING_APPROVAL"
  | "EXECUTING"
  | "VERIFYING"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

export type TargetTier =
  | "accessibility_tree"
  | "app_semantic"
  | "ocr_visual"
  | "coordinate_fallback"
  | "none";

export interface AccessibilityNode {
  app: string;
  name: string;
  role: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export interface SemanticElementCandidate {
  label: string;
  description?: string;
  role?: string;
  app?: string;
  tier: Exclude<TargetTier, "none">;
  x?: number;
  y?: number;
}

export interface SemanticTargetMatch {
  found: boolean;
  query: string;
  description: string;
  tier: TargetTier;
  confidence: number;
  x?: number;
  y?: number;
  intendedAction: string;
  safe: boolean;
  requiresApproval: boolean;
  needsClarification: boolean;
  clarificationPrompt?: string;
  candidates: Array<{ label: string; tier: TargetTier; confidence: number }>;
}

export interface DesktopSessionSnapshot {
  state: DesktopSessionState;
  canSeeScreen: boolean;
  canControlDesktop: boolean;
  screenPermissionGranted: boolean;
  geminiVisionAuthorized: boolean;
  captureIntervalSec: number;
  captureMode: "full" | "window";
  frameFresh: boolean;
  frameAgeMs: number | null;
  frameMaxAgeMs: number;
  processedFrames: number;
  skippedIdenticalFrames: number;
  pausedReason: string | null;
  lastError: string | null;
  updatedAt: number;
}

export interface LiveTaskStep {
  id: string;
  title: string;
  tool: string;
  args: Record<string, unknown>;
  riskLevel: RiskLevel;
  verification: string;
  requiresFreshScreen: boolean;
  requiresApproval: boolean;
  status: "pending" | "awaiting_approval" | "executing" | "verifying" | "completed" | "failed" | "cancelled";
  verificationResult?: string;
  approvalId?: string;
  error?: string;
}

export interface LiveTaskSnapshot {
  id: string | null;
  request: string;
  state: TaskState;
  source: "gemini" | "deterministic" | "idle";
  currentStepIndex: number;
  steps: LiveTaskStep[];
  activeTarget: SemanticTargetMatch | null;
  screenAwarenessNote: string;
  verificationStatus: string;
  error: string | null;
  recoverySuggestion: string | null;
  startedAt: number | null;
  updatedAt: number;
}

const CONFIDENCE_THRESHOLD = 0.65;
const DEFAULT_FRAME_MAX_AGE_MS = 15_000;
const MAX_TASK_STEPS = 10;

export class VisualContextStore {
  private frameHash: string | null = null;
  private frameDataUrl: string | null = null;
  private capturedAt: number | null = null;
  private source: "browser" | "local_agent" | null = null;
  private captureMode: "full" | "window" = "full";
  private processedFrames = 0;
  private skippedIdenticalFrames = 0;
  private ocrText = "";
  private accessibilityNodes: AccessibilityNode[] = [];
  private appSemanticNodes: SemanticElementCandidate[] = [];
  private visionControls: SemanticElementCandidate[] = [];
  private activeWindow: string | null = null;
  private frameWidth: number | null = null;
  private frameHeight: number | null = null;
  private normalizedBounds: { minX: number; minY: number; maxX: number; maxY: number } = {
    minX: 0,
    minY: 0,
    maxX: 1000,
    maxY: 1000,
  };
  private clipboardPreview: string | null = null;
  private clipboardUpdatedAt: number | null = null;
  public maxAgeMs = DEFAULT_FRAME_MAX_AGE_MS;

  ingestFrame(params: {
    imageDataUrl?: string;
    frameSha256?: string;
    source: "browser" | "local_agent";
    mode?: "full" | "window";
    ocrText?: string;
    accessibilityNodes?: AccessibilityNode[];
    appSemanticNodes?: SemanticElementCandidate[];
    visionControls?: SemanticElementCandidate[];
    activeWindow?: string | null;
    width?: number | null;
    height?: number | null;
    normalizedBounds?: { minX: number; minY: number; maxX: number; maxY: number } | null;
    now?: number;
  }): { changed: boolean; skipped: boolean; frameHash: string | null; capturedAt: number } {
    const now = params.now ?? Date.now();
    const computedHash =
      params.frameSha256 ||
      (params.imageDataUrl
        ? crypto.createHash("sha256").update(params.imageDataUrl).digest("hex")
        : null);

    const isIdentical = Boolean(computedHash && this.frameHash && computedHash === this.frameHash);
    this.capturedAt = now;
    this.source = params.source;
    this.captureMode = params.mode === "window" ? "window" : "full";

    if (params.ocrText !== undefined) {
      this.ocrText = redactSecrets(params.ocrText).slice(0, 12000);
    }
    if (params.accessibilityNodes) {
      this.accessibilityNodes = params.accessibilityNodes.slice(0, 80);
    }
    if (params.appSemanticNodes) {
      this.appSemanticNodes = params.appSemanticNodes.slice(0, 60);
    }
    if (params.visionControls) {
      this.visionControls = params.visionControls.slice(0, 40);
    }
    if (typeof params.activeWindow === "string" && params.activeWindow.trim()) {
      this.activeWindow = redactSecrets(params.activeWindow.trim()).slice(0, 240);
    }
    if (typeof params.width === "number" && Number.isFinite(params.width) && params.width > 0) {
      this.frameWidth = Math.round(params.width);
    }
    if (typeof params.height === "number" && Number.isFinite(params.height) && params.height > 0) {
      this.frameHeight = Math.round(params.height);
    }
    if (
      params.normalizedBounds &&
      Number.isFinite(params.normalizedBounds.minX) &&
      Number.isFinite(params.normalizedBounds.minY) &&
      Number.isFinite(params.normalizedBounds.maxX) &&
      Number.isFinite(params.normalizedBounds.maxY) &&
      params.normalizedBounds.maxX > params.normalizedBounds.minX &&
      params.normalizedBounds.maxY > params.normalizedBounds.minY
    ) {
      this.normalizedBounds = {
        minX: params.normalizedBounds.minX,
        minY: params.normalizedBounds.minY,
        maxX: params.normalizedBounds.maxX,
        maxY: params.normalizedBounds.maxY,
      };
    }

    if (isIdentical) {
      this.skippedIdenticalFrames += 1;
      return { changed: false, skipped: true, frameHash: this.frameHash, capturedAt: now };
    }

    if (computedHash) {
      this.frameHash = computedHash;
      // Keep only the single latest frame in RAM (bounded memory for i7-1185G7 / Iris Xe)
      this.frameDataUrl = params.imageDataUrl ?? null;
      this.processedFrames += 1;
    }

    return { changed: true, skipped: false, frameHash: this.frameHash, capturedAt: now };
  }

  updateVisionControls(controls: SemanticElementCandidate[]): void {
    this.visionControls = controls.slice(0, 40);
  }

  updateAccessibilityNodes(nodes: AccessibilityNode[]): void {
    this.accessibilityNodes = nodes.slice(0, 80);
  }

  updateOcrText(text: string): void {
    this.ocrText = redactSecrets(text).slice(0, 12000);
  }

  isFresh(now = Date.now()): boolean {
    if (this.capturedAt === null) return false;
    return now - this.capturedAt <= this.maxAgeMs;
  }

  getAgeMs(now = Date.now()): number | null {
    if (this.capturedAt === null) return null;
    return Math.max(0, now - this.capturedAt);
  }

  getLatestFrame(): string | null {
    return this.frameDataUrl;
  }

  getOcrText(): string {
    return this.ocrText;
  }

  getAccessibilityNodes(): AccessibilityNode[] {
    return this.accessibilityNodes;
  }

  getAppSemanticNodes(): SemanticElementCandidate[] {
    return this.appSemanticNodes;
  }

  getVisionControls(): SemanticElementCandidate[] {
    return this.visionControls;
  }

  updateActiveWindow(title: string | null): void {
    this.activeWindow =
      typeof title === "string" && title.trim()
        ? redactSecrets(title.trim()).slice(0, 240)
        : null;
  }

  updateClipboard(text: string | null): void {
    if (typeof text === "string" && text.trim()) {
      this.clipboardPreview = redactSecrets(text).slice(0, 500);
      this.clipboardUpdatedAt = Date.now();
    } else {
      this.clipboardPreview = null;
      this.clipboardUpdatedAt = null;
    }
  }

  getClipboardPreview(): { preview: string | null; updatedAt: number | null } {
    return {
      preview: this.clipboardPreview,
      updatedAt: this.clipboardUpdatedAt,
    };
  }

  getFrameMetadata() {
    return {
      activeWindow: this.activeWindow,
      width: this.frameWidth,
      height: this.frameHeight,
      normalizedBounds: { ...this.normalizedBounds },
      clipboardPreview: this.clipboardPreview,
      clipboardUpdatedAt: this.clipboardUpdatedAt,
    };
  }

  getStats(now = Date.now()) {
    return {
      hasFrame: Boolean(this.frameDataUrl || this.ocrText || this.accessibilityNodes.length > 0),
      source: this.source,
      captureMode: this.captureMode,
      frameFresh: this.isFresh(now),
      frameAgeMs: this.getAgeMs(now),
      frameMaxAgeMs: this.maxAgeMs,
      processedFrames: this.processedFrames,
      skippedIdenticalFrames: this.skippedIdenticalFrames,
      activeWindow: this.activeWindow,
      width: this.frameWidth,
      height: this.frameHeight,
      normalizedBounds: { ...this.normalizedBounds },
      clipboardPreview: this.clipboardPreview,
    };
  }

  release(): void {
    this.frameHash = null;
    this.frameDataUrl = null;
    this.capturedAt = null;
    this.source = null;
    this.ocrText = "";
    this.accessibilityNodes = [];
    this.appSemanticNodes = [];
    this.visionControls = [];
    this.activeWindow = null;
    this.frameWidth = null;
    this.frameHeight = null;
    this.normalizedBounds = { minX: 0, minY: 0, maxX: 1000, maxY: 1000 };
    this.clipboardPreview = null;
    this.clipboardUpdatedAt = null;
  }
}

function normalizeQuery(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9\u0B80-\u0BFF\s]+/g, " ").replace(/\s+/g, " ").trim();
}

function scoreMatch(query: string, label: string, role?: string): number {
  const q = normalizeQuery(query);
  const l = normalizeQuery(`${label} ${role || ""}`);
  if (!q || !l) return 0;
  if (l === q || normalizeQuery(label) === q) return 1.0;
  if (l.includes(q)) return 0.9;
  const qTokens = q.split(" ").filter(Boolean);
  const lTokens = new Set(l.split(" ").filter(Boolean));
  let hits = 0;
  for (const tok of qTokens) {
    if (lTokens.has(tok) || l.includes(tok)) hits += 1;
  }
  return qTokens.length > 0 ? hits / qTokens.length : 0;
}

/**
 * 4-tier Semantic Element Targeting:
 * 1. Accessibility Tree (AT-SPI)
 * 2. Application Semantic Info
 * 3. OCR Text & Visual Recognition
 * 4. Coordinate-based fallback (low confidence -> asks user for clarification)
 */
export function resolveSemanticElement(params: {
  query: string;
  role?: string;
  intendedAction?: string;
  accessibilityNodes: AccessibilityNode[];
  appSemanticNodes: SemanticElementCandidate[];
  visionControls: SemanticElementCandidate[];
  ocrText?: string;
  fallbackCoordinates?: { x: number; y: number };
}): SemanticTargetMatch {
  const intendedAction = params.intendedAction || "click";
  const sensitivePattern = /\b(delete|remove|format|send|submit|pay|purchase|lock|shutdown|logout|install|uninstall)\b/i;
  const actionIsSensitive = sensitivePattern.test(params.query);

  const scored: Array<{
    candidate: SemanticElementCandidate;
    confidence: number;
  }> = [];

  // Tier 1: Accessibility Tree (highest reliability)
  for (const node of params.accessibilityNodes) {
    const sim = scoreMatch(params.query, node.name, node.role);
    if (sim > 0.35) {
      const roleBoost = params.role && node.role.toLowerCase().includes(params.role.toLowerCase()) ? 0.04 : 0;
      const conf = Math.min(0.98, Number((0.52 + sim * 0.44 + roleBoost).toFixed(2)));
      scored.push({
        candidate: {
          label: node.name,
          description: `${node.app}: ${node.role} "${node.name}"`,
          role: node.role,
          app: node.app,
          tier: "accessibility_tree",
          x: node.x,
          y: node.y,
        },
        confidence: conf,
      });
    }
  }

  // Tier 2: Application Semantic Info
  for (const node of params.appSemanticNodes) {
    const sim = scoreMatch(params.query, node.label, node.role);
    if (sim > 0.35) {
      const conf = Math.min(0.92, Number((0.46 + sim * 0.44).toFixed(2)));
      scored.push({
        candidate: { ...node, tier: "app_semantic" },
        confidence: conf,
      });
    }
  }

  // Tier 3: OCR Text & Vision Recognition
  for (const ctrl of params.visionControls) {
    const sim = scoreMatch(params.query, `${ctrl.label} ${ctrl.description || ""}`, ctrl.role);
    if (sim > 0.35) {
      const conf = Math.min(0.84, Number((0.4 + sim * 0.42).toFixed(2)));
      scored.push({
        candidate: { ...ctrl, tier: "ocr_visual" },
        confidence: conf,
      });
    }
  }

  if (params.ocrText && scored.length === 0) {
    const lines = params.ocrText.split("\n").map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      const sim = scoreMatch(params.query, line);
      if (sim >= 0.6) {
        scored.push({
          candidate: {
            label: line.slice(0, 80),
            description: `OCR visible text match: "${line.slice(0, 80)}"`,
            tier: "ocr_visual",
            role: "text",
          },
          confidence: Number((0.45 + sim * 0.32).toFixed(2)),
        });
      }
    }
  }

  // Tier 4: Coordinate fallback (last resort, always low confidence -> clarify!)
  if (scored.length === 0 && params.fallbackCoordinates) {
    scored.push({
      candidate: {
        label: `Screen coordinates (${params.fallbackCoordinates.x}, ${params.fallbackCoordinates.y})`,
        description: `Coordinate fallback for "${params.query}"`,
        tier: "coordinate_fallback",
        x: params.fallbackCoordinates.x,
        y: params.fallbackCoordinates.y,
      },
      confidence: 0.45,
    });
  }

  const tierOrder: Record<Exclude<TargetTier, "none">, number> = {
    accessibility_tree: 0,
    app_semantic: 1,
    ocr_visual: 2,
    coordinate_fallback: 3,
  };

  scored.sort((a, b) => {
    if (Math.abs(b.confidence - a.confidence) > 0.08) return b.confidence - a.confidence;
    return tierOrder[a.candidate.tier] - tierOrder[b.candidate.tier];
  });

  if (scored.length === 0) {
    return {
      found: false,
      query: params.query,
      description: `Could not locate "${params.query}" in the current accessibility tree, semantic metadata, or OCR/vision context.`,
      tier: "none",
      confidence: 0,
      intendedAction,
      safe: !actionIsSensitive,
      requiresApproval: true,
      needsClarification: true,
      clarificationPrompt: `I could not confidently locate "${params.query}" on the current screen. Could you refresh screen capture or clarify which control you mean?`,
      candidates: [],
    };
  }

  const best = scored[0];
  const ambiguous = scored.length > 1 && best.confidence - scored[1].confidence < 0.08;
  const lowConfidence = best.confidence < CONFIDENCE_THRESHOLD || best.candidate.tier === "coordinate_fallback";
  const needsClarification = lowConfidence || ambiguous;

  return {
    found: true,
    query: params.query,
    description: best.candidate.description || best.candidate.label,
    tier: best.candidate.tier,
    confidence: best.confidence,
    x: best.candidate.x,
    y: best.candidate.y,
    intendedAction,
    safe: !actionIsSensitive && !needsClarification,
    requiresApproval: actionIsSensitive || needsClarification || intendedAction !== "inspect",
    needsClarification,
    clarificationPrompt: needsClarification
      ? `Target "${best.candidate.label}" has ${Math.round(best.confidence * 100)}% confidence (${best.candidate.tier}). Please confirm or clarify before Ultron clicks.`
      : undefined,
    candidates: scored.slice(0, 4).map((s) => ({
      label: s.candidate.label,
      tier: s.candidate.tier,
      confidence: s.confidence,
    })),
  };
}

/**
 * Deterministic safe task breakdown for common desktop requests when Gemini is unavailable
 * or while transitioning through UNDERSTANDING -> PLANNING.
 */
export function buildDeterministicDesktopSteps(request: string): LiveTaskStep[] {
  const lower = request.toLowerCase();
  const steps: LiveTaskStep[] = [];
  const push = (
    title: string,
    tool: string,
    args: Record<string, unknown>,
    verification: string,
    requiresFreshScreen = false,
  ) => {
    const def = ALLOWLISTED_TOOLS[tool];
    if (!def) return;
    steps.push({
      id: `step_${steps.length + 1}`,
      title,
      tool,
      args,
      riskLevel: def.riskLevel,
      verification,
      requiresFreshScreen,
      requiresApproval: def.riskLevel !== "low",
      status: "pending",
    });
  };

  if (/\b(browser|firefox|chrome|documentation|docs)\b/.test(lower) && /\b(open|search|find)\b/.test(lower)) {
    push("Inspect desktop connection & status", "get_desktop_status", {}, "Confirm Linux desktop session is active.");
    push("Open web browser", "open_application", { app: "firefox" }, "Verify browser window appears in desktop status.");
    push("Inspect browser accessibility tree", "inspect_accessibility_tree", {}, "Locate address/search bar semantically.", true);
    const searchQuery = request.replace(/.*?\b(?:search for|find)\b/i, "").trim() || "project documentation";
    push("Focus address bar (Ctrl+L)", "press_key", { keys: ["Ctrl", "l"] }, "Address bar receives keyboard focus.", true);
    push(`Type "${searchQuery.slice(0, 60)}"`, "type_text", { text: searchQuery.slice(0, 120) }, "Verify query text appears in address bar.", true);
    push("Submit search (Return)", "press_key", { keys: ["Return"] }, "Verify destination page loads.", true);
    return steps.slice(0, MAX_TASK_STEPS);
  }

  if (/\b(find|where|click)\b/.test(lower) && /\b(save|settings|submit|button|icon|menu)\b/.test(lower)) {
    const target = request.replace(/.*?\b(?:find|click|where is|where should i click)\b/i, "").replace(/[?.!]+$/, "").trim() || "Save";
    push("Refresh screen & accessibility context", "inspect_accessibility_tree", {}, "Ensure visible elements are fresh.");
    push(`Locate "${target}" semantically`, "find_visible_element", { query: target, intendedAction: /\bclick\b/.test(lower) ? "click" : "inspect" }, "Report target tier, confidence, and safety.", true);
    if (/\bclick\b/.test(lower)) {
      push(`Click "${target}"`, "click_element", { target }, "Verify UI responded to click.", true);
    }
    return steps;
  }

  if (/\bbrightness\b/.test(lower)) {
    const match = lower.match(/\b(\d{1,3})\s*%?/);
    const level = match ? Math.max(10, Math.min(100, Number(match[1]))) : /\b(increase|up|higher)\b/.test(lower) ? 80 : 45;
    push(`Set display brightness to ${level}%`, "set_brightness", { level }, "Read back new display brightness percentage.");
    return steps;
  }

  if (/\block\b.*\bscreen\b/.test(lower)) {
    push("Lock Linux desktop session", "lock_screen", {}, "Confirm session lock command succeeded.");
    return steps;
  }

  if (/\b(what is on my screen|explain|error|read this page|summarize|form)\b/.test(lower)) {
    push("Capture fresh authorized screen frame", "capture_screen", { mode: "full", maxWidth: 1024 }, "Verify fresh non-stale frame captured.");
    push("Inspect accessibility tree", "inspect_accessibility_tree", {}, "Read visible windows, dialogs, and controls.");
    push("Extract visible screen text via OCR", "read_ocr", { lang: "eng+tam" }, "Extract untrusted screen text for analysis.");
    return steps;
  }

  push("Inspect current desktop status", "get_desktop_status", {}, "Check whether the local Linux agent is connected.");
  push("Capture fresh screen context", "capture_screen", { mode: "full", maxWidth: 1024 }, "Gather fresh visual state before acting.");
  return steps;
}

export class DesktopSessionManager {
  public readonly visual = new VisualContextStore();
  private sessionState: DesktopSessionState = "disconnected";
  private screenPermissionGranted = false;
  private geminiVisionAuthorized = false;
  private captureIntervalSec = 0; // 0 = manual on demand
  private pausedReason: string | null = null;
  private lastError: string | null = null;
  private updatedAt = Date.now();

  private task: LiveTaskSnapshot = {
    id: null,
    request: "",
    state: "IDLE",
    source: "idle",
    currentStepIndex: -1,
    steps: [],
    activeTarget: null,
    screenAwarenessNote: "No active screen context.",
    verificationStatus: "Idle",
    error: null,
    recoverySuggestion: null,
    startedAt: null,
    updatedAt: Date.now(),
  };

  setSessionState(state: DesktopSessionState, detail?: { error?: string | null; pausedReason?: string | null }) {
    this.sessionState = state;
    if (detail?.error !== undefined) this.lastError = detail.error ? redactSecrets(detail.error) : null;
    if (detail?.pausedReason !== undefined) this.pausedReason = detail.pausedReason;
    this.updatedAt = Date.now();
  }

  setScreenPermission(granted: boolean, geminiVisionAuthorized?: boolean) {
    this.screenPermissionGranted = granted;
    if (geminiVisionAuthorized !== undefined) {
      this.geminiVisionAuthorized = granted && geminiVisionAuthorized;
    } else if (!granted) {
      this.geminiVisionAuthorized = false;
    }
    if (!granted) {
      this.visual.release();
    }
    this.updatedAt = Date.now();
  }

  setGeminiVisionAuthorized(authorized: boolean) {
    this.geminiVisionAuthorized = this.screenPermissionGranted && authorized;
    this.updatedAt = Date.now();
  }

  setCaptureInterval(seconds: number) {
    const allowed = [0, 3, 5, 10, 15];
    this.captureIntervalSec = allowed.includes(seconds) ? seconds : 0;
    this.updatedAt = Date.now();
  }

  isGeminiVisionAuthorized(): boolean {
    return this.screenPermissionGranted && this.geminiVisionAuthorized;
  }

  getSessionSnapshot(localAgentConnected: boolean, now = Date.now()): DesktopSessionSnapshot {
    const vStats = this.visual.getStats(now);
    const effectiveState: DesktopSessionState =
      this.sessionState === "paused" ||
      this.sessionState === "stopped" ||
      this.sessionState === "error" ||
      this.sessionState === "processing" ||
      this.sessionState === "executing_action" ||
      this.sessionState === "connecting" ||
      this.sessionState === "permission_required"
        ? this.sessionState
        : this.screenPermissionGranted && vStats.hasFrame
          ? "screen_sharing_active"
          : localAgentConnected
            ? "connected"
            : "disconnected";

    return {
      state: effectiveState,
      canSeeScreen: this.screenPermissionGranted && (vStats.hasFrame || localAgentConnected),
      canControlDesktop: localAgentConnected && effectiveState !== "paused" && effectiveState !== "stopped",
      screenPermissionGranted: this.screenPermissionGranted,
      geminiVisionAuthorized: this.isGeminiVisionAuthorized(),
      captureIntervalSec: this.captureIntervalSec,
      captureMode: vStats.captureMode,
      frameFresh: vStats.frameFresh,
      frameAgeMs: vStats.frameAgeMs,
      frameMaxAgeMs: vStats.frameMaxAgeMs,
      processedFrames: vStats.processedFrames,
      skippedIdenticalFrames: vStats.skippedIdenticalFrames,
      pausedReason: this.pausedReason,
      lastError: this.lastError,
      updatedAt: this.updatedAt,
    };
  }

  getTaskSnapshot(): LiveTaskSnapshot {
    return structuredClone(this.task);
  }

  startTask(request: string, steps: LiveTaskStep[], source: "gemini" | "deterministic"): LiveTaskSnapshot {
    const bounded = steps.slice(0, MAX_TASK_STEPS);
    this.task = {
      id: `tsk_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      request: redactSecrets(request),
      state: "PLANNING",
      source,
      currentStepIndex: bounded.length > 0 ? 0 : -1,
      steps: bounded,
      activeTarget: null,
      screenAwarenessNote: this.visual.isFresh()
        ? "Fresh authorized screen context loaded."
        : "Screen context is stale or absent — will verify before visual actions.",
      verificationStatus: "Plan prepared",
      error: null,
      recoverySuggestion: null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.sessionState = "processing";
    return this.getTaskSnapshot();
  }

  updateTaskState(patch: Partial<LiveTaskSnapshot>): LiveTaskSnapshot {
    this.task = {
      ...this.task,
      ...patch,
      updatedAt: Date.now(),
    };
    return this.getTaskSnapshot();
  }

  pauseForManualTakeover(reason = "Manual keyboard or mouse input detected."): void {
    this.setSessionState("paused", { pausedReason: reason });
    if (
      this.task.state === "EXECUTING" ||
      this.task.state === "PLANNING" ||
      this.task.state === "UNDERSTANDING" ||
      this.task.state === "VERIFYING"
    ) {
      this.task.verificationStatus = `Paused: ${reason}`;
      this.task.recoverySuggestion = "Resume when ready, redirect the task, or click Stop to cancel.";
      this.task.updatedAt = Date.now();
    }
  }

  resume(localAgentConnected: boolean): void {
    this.pausedReason = null;
    this.lastError = null;
    this.sessionState = this.screenPermissionGranted
      ? "screen_sharing_active"
      : localAgentConnected
        ? "connected"
        : "disconnected";
    this.updatedAt = Date.now();
  }

  cancelAll(reason = "Cancelled by user Stop."): void {
    this.sessionState = "stopped";
    this.pausedReason = null;
    this.updatedAt = Date.now();
    if (this.task.state !== "IDLE" && this.task.state !== "COMPLETED") {
      this.task.state = "CANCELLED";
      this.task.verificationStatus = reason;
      this.task.recoverySuggestion = "All active and queued actions were cancelled cleanly.";
      for (const step of this.task.steps) {
        if (step.status === "pending" || step.status === "executing" || step.status === "awaiting_approval" || step.status === "verifying") {
          step.status = "cancelled";
        }
      }
      this.task.updatedAt = Date.now();
    }
  }

  endSession(): void {
    this.cancelAll("Desktop session ended.");
    this.visual.release();
    this.screenPermissionGranted = false;
    this.geminiVisionAuthorized = false;
    this.captureIntervalSec = 0;
    this.sessionState = "disconnected";
    this.updatedAt = Date.now();
  }
}
