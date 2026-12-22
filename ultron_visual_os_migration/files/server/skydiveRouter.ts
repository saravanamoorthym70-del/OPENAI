import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Router, type Request, type Response } from "express";
import {
  classifyIntent,
  detectAutonomousScreenContext,
  extractProposedActionCommand,
  groundingBoxToOverlayAnnotation,
  isHighRiskActionPhrase,
  mapNormalizedToPixels,
  normalizePacingMode,
  PACING_CONFIGS,
  type NormalizedGroundingBox,
  type PacingMode,
} from "./intentRouter.ts";
import { redactSecrets } from "./safety.ts";
import type { CompanionRuntime } from "./companionRouter.ts";
import type { OverlayAnnotation } from "../frontend/src/lib/overlayAnnotations.ts";
import type { AuditLogger } from "./security.ts";

export interface SkydiveActionTaken {
  tool: string;
  status: "executed" | "pending_confirmation" | "failed" | "skipped";
  detail: string;
  args?: Record<string, unknown>;
}

export interface SkydiveTaskStep {
  tool: string;
  window: string;
  summary: string;
  status: SkydiveActionTaken["status"];
  ts: number;
}

export interface SharedTaskContext {
  conversationId: string;
  activeWindow: string;
  extractedText: string;
  lastAction: string;
  pacingMode: PacingMode;
  lastGrounding: {
    normalized: { x: number; y: number; w: number; h: number };
    pixel: { x: number; y: number; screenWidth: number; screenHeight: number };
    annotation: OverlayAnnotation;
  } | null;
  stepHistory: SkydiveTaskStep[];
  updatedAt: number;
}

export interface SkydiveState {
  active: boolean;
  status: "idle" | "listening" | "thinking" | "acting" | "speaking" | "awaiting_confirmation";
  activeWindow: string;
  conversationId: string;
  pacingMode: PacingMode;
  updatedAt: number;
}

const SHARED_CONTEXT_TTL_MS = 15 * 60 * 1000;
const MAX_STEP_HISTORY = 20;

export interface SkydiveRouterDeps {
  companion: CompanionRuntime;
  auditLogger: AuditLogger;
  getUserId: (req: Request) => string;
  recordUltronAction?: (tool: string, args: Record<string, unknown>, result: string, channel?: string) => void;
  visionAgentUrl?: string;
  visionAgentToken?: string;
  visionFetchTimeoutMs?: number;
}

interface AgentVisionPayload {
  activeWindow: string | null;
  ocrText: string;
  imageDataUrl?: string;
}

function resolveLocalAgentPairing(deps: SkydiveRouterDeps): { url: string; token: string } {
  const envUrl = process.env.ULTRON_AGENT_URL?.trim();
  const envToken = process.env.ULTRON_AGENT_TOKEN?.trim() || "";
  if (deps.visionAgentUrl || deps.visionAgentToken) {
    return {
      url: (deps.visionAgentUrl || envUrl || "http://127.0.0.1:47821").replace(/\/+$/, ""),
      token: deps.visionAgentToken || envToken,
    };
  }
  if (process.env.ULTRON_DISABLE_PERSISTED_PAIRING !== "1") {
    try {
      const cfgPath =
        process.env.ULTRON_AGENT_CONFIG_PATH?.trim() ||
        path.join(os.homedir(), ".config", "ultron", "agent-pairing.json");
      if (fs.existsSync(cfgPath)) {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as { url?: unknown; token?: unknown };
        const diskUrl = typeof parsed.url === "string" ? parsed.url.trim() : "";
        const diskToken = typeof parsed.token === "string" ? parsed.token.trim() : "";
        return {
          url: (envUrl || diskUrl || "http://127.0.0.1:47821").replace(/\/+$/, ""),
          token: envToken || diskToken,
        };
      }
    } catch {
      // Ignore invalid/unreadable pairing config and use default loopback URL
    }
  }
  return {
    url: (envUrl || "http://127.0.0.1:47821").replace(/\/+$/, ""),
    token: envToken,
  };
}

async function fetchAgentVisionCapture(
  deps: SkydiveRouterDeps,
): Promise<AgentVisionPayload | null> {
  const { url, token } = resolveLocalAgentPairing(deps);
  const timeoutMs = deps.visionFetchTimeoutMs ?? 3500;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${url}/vision/capture?image=1&ocr=1`, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      ok?: boolean;
      active_window?: unknown;
      ocr_text?: unknown;
      ocrText?: unknown;
      imageDataUrl?: unknown;
    };
    if (!data?.ok) return null;
    const activeWindow =
      typeof data.active_window === "string" && data.active_window.trim()
        ? redactSecrets(data.active_window.trim()).slice(0, 160)
        : null;
    const rawOcr =
      typeof data.ocr_text === "string"
        ? data.ocr_text
        : typeof data.ocrText === "string"
          ? data.ocrText
          : "";
    const ocrText = redactSecrets(rawOcr.trim()).slice(0, 2000);
    const imageDataUrl =
      typeof data.imageDataUrl === "string" && data.imageDataUrl.startsWith("data:image/")
        ? data.imageDataUrl
        : undefined;
    return { activeWindow, ocrText, imageDataUrl };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const EXIT_SKYDIVE_RE =
  /^\s*(?:ultron[, ]+)?(?:exit|close|hide|quit|stop|deactivate)\s+skydive(?:\s+mode)?[.!\s]*$/i;

const EXPLICIT_DESTRUCTIVE_RE =
  /\b(rm\s+-rf|rm\s+-r|delete\s+(?:the\s+)?file|wipe\s+disk|format\s+drive|shutdown|reboot|poweroff|send\s+(?:this\s+)?(?:email|mail|message)|sudo\s+)\b/i;

export function createSkydiveRouter(deps: SkydiveRouterDeps): {
  router: Router;
  getState: () => SkydiveState;
} {
  const router = Router();
  const state: SkydiveState = {
    active: false,
    status: "idle",
    activeWindow: "",
    conversationId: "skydive-main",
    pacingMode: "balanced",
    updatedAt: Date.now(),
  };

  const taskContexts = new Map<string, SharedTaskContext>();
  const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9._:-]{1,120}$/;
  const ALLOWED_STOP_SOURCES = new Set(["manual", "double_esc", "physical_mouse", "barge_in", "api_stop"]);

  const sanitizeConversationId = (raw: unknown, fallback: string): string => {
    if (typeof raw !== "string") return fallback;
    const trimmed = raw.trim();
    return SAFE_CONVERSATION_ID_RE.test(trimmed) ? trimmed : fallback;
  };

  const contextKey = (userId: string, conversationId: string): string => `${userId}\0${conversationId}`;

  const getOrCreateContext = (
    userId: string,
    conversationId: string,
    activeWindow?: string,
  ): SharedTaskContext => {
    const now = Date.now();
    // Prune expired conversation contexts to keep memory bounded
    for (const [k, v] of taskContexts.entries()) {
      if (now - v.updatedAt > SHARED_CONTEXT_TTL_MS) {
        taskContexts.delete(k);
      }
    }
    const key = contextKey(userId, conversationId);
    const existing = taskContexts.get(key);
    if (existing) {
      if (activeWindow && activeWindow !== "Active Desktop App") {
        existing.activeWindow = activeWindow;
      }
      existing.pacingMode = state.pacingMode;
      existing.updatedAt = now;
      return existing;
    }
    const created: SharedTaskContext = {
      conversationId,
      activeWindow: activeWindow || state.activeWindow || "Active Desktop App",
      extractedText: "",
      lastAction: "",
      pacingMode: state.pacingMode,
      lastGrounding: null,
      stepHistory: [],
      updatedAt: now,
    };
    taskContexts.set(key, created);
    return created;
  };

  const recordStep = (
    ctx: SharedTaskContext,
    tool: string,
    windowTitle: string,
    summary: string,
    status: SkydiveActionTaken["status"],
  ) => {
    ctx.activeWindow = windowTitle || ctx.activeWindow;
    ctx.lastAction = `${tool}: ${redactSecrets(summary).slice(0, 140)}`;
    ctx.stepHistory.push({
      tool,
      window: ctx.activeWindow,
      summary: redactSecrets(summary).slice(0, 180),
      status,
      ts: Date.now(),
    });
    if (ctx.stepHistory.length > MAX_STEP_HISTORY) {
      ctx.stepHistory.splice(0, ctx.stepHistory.length - MAX_STEP_HISTORY);
    }
    ctx.updatedAt = Date.now();
  };

  router.get("/status", async (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const detectedWindow = await deps.companion.getActiveWindowTitle().catch(() => null);
    if (detectedWindow) {
      state.activeWindow = detectedWindow;
    }
    const agent = deps.companion.getLocalAgentStatus();
    const pending = deps.companion.getPendingApprovals();
    const wakeWord = await deps.companion.getWakeWordStatus().catch(() => ({ state: "unavailable" }));
    const ctx = getOrCreateContext(userId, state.conversationId, state.activeWindow || detectedWindow || undefined);

    res.json({
      active: state.active,
      status: pending.length > 0 && state.active ? "awaiting_confirmation" : state.status,
      active_window: state.activeWindow || detectedWindow || "Active Desktop App",
      local_agent_connected: agent.connected,
      ydotool_ready: agent.connected,
      desktop_session: agent.desktopSession,
      pacing_mode: state.pacingMode,
      pacing_config: PACING_CONFIGS[state.pacingMode],
      task_context: {
        conversation_id: ctx.conversationId,
        active_window: ctx.activeWindow,
        extracted_text: ctx.extractedText,
        last_action: ctx.lastAction,
        pacing_mode: ctx.pacingMode,
        last_grounding: ctx.lastGrounding,
        step_history: ctx.stepHistory,
      },
      pending_confirmation: pending[0]
        ? {
            id: pending[0].id,
            actionHash: pending[0].actionHash,
            summary: pending[0].summary,
            tool: pending[0].tool,
            riskLevel: pending[0].riskLevel,
          }
        : null,
      conversation_id: state.conversationId,
      wake_word: wakeWord,
      updated_at: state.updatedAt,
    });
  });

  router.get("/context", (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const cid = sanitizeConversationId(req.query?.conversation_id, state.conversationId);
    const ctx = getOrCreateContext(userId, cid);
    return res.json({
      ok: true,
      task_context: {
        conversation_id: ctx.conversationId,
        active_window: ctx.activeWindow,
        extracted_text: ctx.extractedText,
        last_action: ctx.lastAction,
        pacing_mode: ctx.pacingMode,
        last_grounding: ctx.lastGrounding,
        step_history: ctx.stepHistory,
        updated_at: ctx.updatedAt,
      },
    });
  });

  router.post("/pacing", async (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const rawMode = req.body?.mode;
    if (typeof rawMode !== "string" || !rawMode.trim()) {
      return res.status(400).json({
        ok: false,
        error: "mode must be one of: deliberate, balanced, high_speed (or aliases slow, fast).",
      });
    }
    const normalizedInput = rawMode.trim().toLowerCase();
    if (
      !["deliberate", "slow", "balanced", "normal", "high_speed", "high-speed", "fast"].includes(
        normalizedInput,
      )
    ) {
      return res.status(400).json({
        ok: false,
        error: "mode must be one of: deliberate, balanced, high_speed (or aliases slow, fast).",
      });
    }
    const mode = normalizePacingMode(normalizedInput);
    state.pacingMode = mode;
    state.updatedAt = Date.now();
    const ctx = getOrCreateContext(userId, state.conversationId);
    ctx.pacingMode = mode;

    // Best-effort forward to local agent when reachable
    let agentSynced = false;
    try {
      const { url, token } = resolveLocalAgentPairing(deps);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      try {
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (token) headers.Authorization = `Bearer ${token}`;
        const r = await fetch(`${url}/v1/pacing`, {
          method: "POST",
          headers,
          body: JSON.stringify({ mode }),
          signal: controller.signal,
        });
        agentSynced = r.ok;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      agentSynced = false;
    }

    return res.json({
      ok: true,
      pacing_mode: mode,
      pacing_config: PACING_CONFIGS[mode],
      agent_synced: agentSynced,
    });
  });

  router.post("/ground", async (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const rawX = req.body?.x;
    const rawY = req.body?.y;
    const rawW = req.body?.w;
    const rawH = req.body?.h;
    if (typeof rawX !== "number" || typeof rawY !== "number") {
      return res.status(400).json({
        ok: false,
        error: "x and y must be finite numbers in 0..1000.",
      });
    }
    if ((rawW !== undefined && typeof rawW !== "number") || (rawH !== undefined && typeof rawH !== "number")) {
      return res.status(400).json({
        ok: false,
        error: "w and h must be finite numbers in (0..1000] when provided.",
      });
    }
    const box: NormalizedGroundingBox = {
      x: rawX,
      y: rawY,
      w: rawW !== undefined ? rawW : 80,
      h: rawH !== undefined ? rawH : 80,
      label: typeof req.body?.label === "string" ? req.body.label : "Target",
      kind:
        req.body?.kind === "circle" || req.body?.kind === "arrow" || req.body?.kind === "box"
          ? req.body.kind
          : "box",
    };
    const screenWidth =
      typeof req.body?.screen_width === "number" && Number.isFinite(req.body.screen_width)
        ? req.body.screen_width
        : 1920;
    const screenHeight =
      typeof req.body?.screen_height === "number" && Number.isFinite(req.body.screen_height)
        ? req.body.screen_height
        : 1080;

    const pixel = mapNormalizedToPixels(box.x, box.y, screenWidth, screenHeight);
    const annotation = groundingBoxToOverlayAnnotation(box);
    if (!pixel || !annotation) {
      return res.status(400).json({
        ok: false,
        error: "x and y must be finite numbers in 0..1000, w and h in (0..1000], and screen dimensions valid.",
      });
    }

    const cid = sanitizeConversationId(req.body?.conversation_id, state.conversationId);
    const ctx = getOrCreateContext(userId, cid);
    const grounding = {
      normalized: { x: box.x, y: box.y, w: box.w ?? 80, h: box.h ?? 80 },
      pixel,
      annotation,
    };
    ctx.lastGrounding = grounding;
    ctx.updatedAt = Date.now();

    return res.json({
      ok: true,
      grounding,
      annotations: [annotation],
    });
  });

  router.post("/stop", async (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const rawSource = typeof req.body?.source === "string" ? req.body.source.trim().toLowerCase() : "manual";
    const source = ALLOWED_STOP_SOURCES.has(rawSource) ? rawSource : "manual";
    const reason =
      typeof req.body?.reason === "string" && req.body.reason.trim()
        ? req.body.reason.trim().slice(0, 160)
        : `Kill switch triggered (${source})`;

    state.status = "idle";
    state.updatedAt = Date.now();
    const ctx = getOrCreateContext(userId, state.conversationId);
    ctx.lastGrounding = null;
    ctx.extractedText = "";
    recordStep(ctx, "kill_switch", state.activeWindow || "Desktop", `${source}: ${reason}`, "skipped");

    const stopped = await deps.companion.triggerGlobalStop(`${source}: ${reason}`);

    deps.auditLogger.record({
      userId,
      category: "desktop",
      action: "skydive_stop",
      status: "ok",
      detail: `${source}: ${redactSecrets(reason)}`,
      ip: req.ip,
    });

    return res.json({
      ok: stopped.ok,
      stopped: true,
      source,
      reason,
      cleared_approvals: stopped.clearedApprovals,
      generation: stopped.generation,
      local_agent_stopped: stopped.localAgentStopped,
    });
  });

  router.post("/toggle", async (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const requestedActive = typeof req.body?.active === "boolean" ? req.body.active : !state.active;
    const reqWindow = typeof req.body?.active_window === "string" ? req.body.active_window.trim() : "";

    state.active = requestedActive;
    state.status = requestedActive ? "listening" : "idle";
    if (reqWindow) {
      state.activeWindow = reqWindow.slice(0, 160);
    } else if (requestedActive) {
      const detected = await deps.companion.getActiveWindowTitle().catch(() => null);
      if (detected) state.activeWindow = detected;
    }
    state.updatedAt = Date.now();

    deps.auditLogger.record({
      userId,
      category: "desktop",
      action: "skydive_toggle",
      status: "ok",
      detail: `Skydive Mode ${state.active ? "activated" : "deactivated"}${state.activeWindow ? ` (${state.activeWindow})` : ""}`,
      ip: req.ip,
    });

    res.json({
      ok: true,
      active: state.active,
      status: state.status,
      active_window: state.activeWindow || "Active Desktop App",
      conversation_id: state.conversationId,
    });
  });

  router.post("/command", async (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const transcriptRaw = String(req.body?.transcript || "").trim();
    if (!transcriptRaw) {
      return res.status(400).json({ ok: false, error: "transcript is required." });
    }
    const transcript = redactSecrets(transcriptRaw.slice(0, 4000));
    const includeScreen = Boolean(req.body?.include_screen);
    const screenFrame =
      typeof req.body?.screen_frame === "string" && req.body.screen_frame.startsWith("data:image/")
        ? req.body.screen_frame
        : undefined;
    const conversationId = sanitizeConversationId(req.body?.conversation_id, state.conversationId);
    const previousAssistantMessage =
      typeof req.body?.previous_assistant_message === "string" && req.body.previous_assistant_message.trim()
        ? req.body.previous_assistant_message.trim()
        : undefined;
    const previousUserMessage =
      typeof req.body?.previous_user_message === "string" && req.body.previous_user_message.trim()
        ? req.body.previous_user_message.trim()
        : undefined;

    const reqActiveWindow =
      typeof req.body?.active_window === "string" ? req.body.active_window.trim() : "";
    const detectedWindow = await deps.companion.getActiveWindowTitle().catch(() => null);
    let targetApp = reqActiveWindow || detectedWindow || state.activeWindow || "Active Desktop App";

    if (EXIT_SKYDIVE_RE.test(transcript)) {
      state.active = false;
      state.status = "idle";
      state.updatedAt = Date.now();
      return res.json({
        ok: true,
        reply_text: "Exiting Skydive Mode.",
        actions_taken: [],
        target_app: targetApp,
        needs_confirmation: false,
        exit_skydive: true,
        stage: "idle",
      });
    }

    state.active = true;
    state.activeWindow = targetApp;
    state.conversationId = conversationId;
    state.status = "thinking";
    state.updatedAt = Date.now();

    const taskCtx = getOrCreateContext(userId, conversationId, targetApp);
    if (typeof req.body?.extracted_text === "string" && req.body.extracted_text.trim()) {
      taskCtx.extractedText = redactSecrets(
        req.body.extracted_text.replace(/[\u0000-\u001f\u007f]/g, " ").trim(),
      ).slice(0, 4000);
    }

    const actionsTaken: SkydiveActionTaken[] = [];
    let annotations: OverlayAnnotation[] = [];

    // 0. Explicit button confirmation/rejection when pending_action_id + confirmed are supplied
    if (typeof req.body?.confirmed === "boolean" && typeof req.body?.pending_action_id === "string") {
      const decision = req.body.confirmed ? "approve" : "reject";
      const expectedHash =
        typeof req.body?.action_hash === "string" ? req.body.action_hash : undefined;
      state.status = req.body.confirmed ? "acting" : "listening";
      const out = await deps.companion.decideApprovalById(
        req.body.pending_action_id,
        decision,
        expectedHash,
      );
      const stepStatus = out.executed ? "executed" : out.ok ? "skipped" : "failed";
      actionsTaken.push({
        tool: out.tool || "approval_gate",
        status: stepStatus,
        detail: out.detail,
        args: out.args,
      });
      recordStep(taskCtx, out.tool || "approval_gate", targetApp, out.detail, stepStatus);
      state.status = "speaking";
      state.updatedAt = Date.now();
      return res.json({
        ok: out.ok,
        reply_text: out.detail,
        actions_taken: actionsTaken,
        target_app: targetApp,
        needs_confirmation: false,
        stage: out.executed ? "completed" : "cancelled",
      });
    }

    // 1. Voice confirmation/cancellation ("confirm" / "cancel" / "yes" / "ok" / "aamam" / "venda")
    const voiceApproval = await deps.companion.resolvePendingApprovalByVoice(transcript, undefined, {
      conversationId,
      previousAssistantMessage,
      previousUserMessage,
    });
    if (voiceApproval.matched) {
      actionsTaken.push({
        tool: voiceApproval.tool || "approval_gate",
        status: voiceApproval.executed
          ? "executed"
          : voiceApproval.decision === "reject"
            ? "skipped"
            : "failed",
        detail: voiceApproval.reply || "",
        args: voiceApproval.args,
      });
      state.status = "speaking";
      state.updatedAt = Date.now();
      return res.json({
        ok: Boolean(voiceApproval.ok),
        reply_text: voiceApproval.reply || "Done.",
        actions_taken: actionsTaken,
        target_app: targetApp,
        needs_confirmation: false,
        stage: voiceApproval.executed ? "completed" : "cancelled",
      });
    }

    const pendingProposedCommand = deps.companion.getPendingProposedAction(conversationId);
    const intent = classifyIntent(transcript, {
      previousAssistantMessage,
      previousUserMessage,
      pendingProposedCommand,
    });

    // 1b. Pre-dispatch risk gate blocks chained high-risk commands AND unparsed/alternate-wording
    // high-risk phrasing before any desktop action executes. Single parsed destructive tools
    // (e.g., system_power, delete_file, sensitive click_element) proceed to Step 2 so they create
    // a parameter-bound SHA-256 approval gate that supports voice confirm/cancel.
    const looksChained =
      /(?:&&|\|\||;|\band\s+then\b|\bthen\s+|\band\s+also\b|\band\s+(?:delete|remove|erase|run|execute|send|email|submit|buy|purchase|checkout|pay|overwrite|wipe|format)\b)/i.test(
        transcript,
      );
    const hasHighRisk = EXPLICIT_DESTRUCTIVE_RE.test(transcript) || isHighRiskActionPhrase(transcript);
    const isSingleParsedTool = intent.intent === "desktop_action" || Boolean(intent.desktopCommand);
    if (hasHighRisk && (!isSingleParsedTool || looksChained)) {
      const highlightAnnotations = taskCtx.lastGrounding ? [taskCtx.lastGrounding.annotation] : [];
      recordStep(
        taskCtx,
        "safety_gate",
        targetApp,
        `Paused high-risk action: ${transcript.slice(0, 90)}`,
        "pending_confirmation",
      );
      state.status = "awaiting_confirmation";
      state.updatedAt = Date.now();
      return res.json({
        ok: true,
        reply_text: `That request looks high-risk for ${targetApp}: "${transcript.slice(0, 90)}". Please review the highlighted target and confirm or cancel.`,
        actions_taken: [
          {
            tool: "safety_gate",
            status: "pending_confirmation",
            detail: "Blocked high-risk phrasing pending explicit confirmation.",
          },
        ],
        target_app: targetApp,
        needs_confirmation: true,
        annotations: highlightAnnotations,
        pacing_mode: state.pacingMode,
        task_context: {
          conversation_id: taskCtx.conversationId,
          active_window: taskCtx.activeWindow,
          extracted_text: taskCtx.extractedText,
          last_action: taskCtx.lastAction,
          pacing_mode: taskCtx.pacingMode,
          step_history: taskCtx.stepHistory,
        },
        stage: "awaiting_confirmation",
      });
    }

    // 2. Direct voice desktop action routed into the active app via local agent / safety gate
    if (intent.intent === "desktop_action" || intent.desktopCommand) {
      state.status = "acting";
      const report = intent.desktopCommand
        ? await deps.companion.executeParsedDesktopCommand(intent.desktopCommand, transcript)
        : await deps.companion.executeVoiceDesktopCommand(transcript);
      if (pendingProposedCommand && intent.desktopCommand) {
        deps.companion.clearPendingProposedAction(conversationId);
      }
      if (report.approvalId) {
        const pending = deps.companion.getPendingApprovals().find((a) => a.id === report.approvalId);
        actionsTaken.push({
          tool: report.parsed?.tool || "desktop_action",
          status: "pending_confirmation",
          detail: report.reply,
          args: report.parsed?.args,
        });
        state.status = "awaiting_confirmation";
        state.updatedAt = Date.now();
        return res.json({
          ok: true,
          reply_text: `Confirm before acting in ${targetApp}: ${report.parsed?.intentSummary || report.reply}. Say "confirm" or "cancel".`,
          actions_taken: actionsTaken,
          target_app: targetApp,
          needs_confirmation: true,
          pending_approval: pending
            ? {
                id: pending.id,
                actionHash: pending.actionHash,
                summary: pending.summary,
                tool: pending.tool,
                riskLevel: pending.riskLevel,
              }
            : {
                id: report.approvalId,
                actionHash: "",
                summary: report.parsed?.intentSummary || "Pending desktop action",
                tool: report.parsed?.tool || "desktop_action",
                riskLevel: "high",
              },
          stage: "awaiting_confirmation",
        });
      }

      actionsTaken.push({
        tool: report.parsed?.tool || "desktop_action",
        status: report.executed ? "executed" : "failed",
        detail: report.reply,
        args: report.parsed?.args,
      });
      recordStep(
        taskCtx,
        report.parsed?.tool || "desktop_action",
        targetApp,
        report.reply,
        report.executed ? "executed" : "failed",
      );
      if (report.parsed) {
        deps.recordUltronAction?.(report.parsed.tool, report.parsed.args, report.reply, "skydive");
      }
      deps.auditLogger.record({
        userId,
        category: "desktop",
        action: "skydive_command",
        status: report.executed ? "ok" : "error",
        detail: `${targetApp}: ${report.parsed?.tool || "desktop"} -> ${report.finalStage}`,
        ip: req.ip,
      });
      state.status = "speaking";
      state.updatedAt = Date.now();
      return res.json({
        ok: report.ok,
        reply_text: report.reply,
        actions_taken: actionsTaken,
        target_app: targetApp,
        needs_confirmation: false,
        pacing_mode: state.pacingMode,
        task_context: {
          conversation_id: taskCtx.conversationId,
          active_window: taskCtx.activeWindow,
          extracted_text: taskCtx.extractedText,
          last_action: taskCtx.lastAction,
          pacing_mode: taskCtx.pacingMode,
          step_history: taskCtx.stepHistory,
        },
        stage: report.finalStage,
      });
    }


    // 4. Screen / context-driven continuation inside target_app
    const autoCtx = detectAutonomousScreenContext(transcript);
    const shouldObserveScreen =
      includeScreen ||
      autoCtx.triggered ||
      intent.intent === "screen_understanding";

    let screenSummary = "";
    let screenOcr = "";
    let effectiveScreenFrame = screenFrame;
    if (shouldObserveScreen && (deps.companion.isLocalAgentConnected() || effectiveScreenFrame)) {
      const observed = await deps.companion.observeScreenContext({
        prompt: transcript,
        language: intent.language,
        imageDataUrl: effectiveScreenFrame,
        includeVision: Boolean(effectiveScreenFrame) || deps.companion.getScreenStatus().geminiVisionAuthorized,
      });
      annotations = observed.annotations;
      if (observed.activeWindow && !reqActiveWindow) {
        targetApp = observed.activeWindow;
        state.activeWindow = targetApp;
      }
      if (observed.ocrText) screenOcr = observed.ocrText;
      if (observed.hasContext) {
        screenSummary = observed.visionSummary || observed.summary;
        actionsTaken.push({
          tool: "observe_screen_context",
          status: "executed",
          detail: observed.activeWindow
            ? `Captured context from ${observed.activeWindow}`
            : "Captured live screen context",
        });
      }
    }

    if (shouldObserveScreen && !screenSummary) {
      const captured = await fetchAgentVisionCapture(deps);
      if (captured) {
        if (captured.activeWindow && !reqActiveWindow) {
          targetApp = captured.activeWindow;
          state.activeWindow = targetApp;
        }
        if (captured.ocrText) {
          screenOcr = captured.ocrText;
        }
        if (captured.imageDataUrl) {
          effectiveScreenFrame = captured.imageDataUrl;
          const observed = await deps.companion.observeScreenContext({
            prompt: transcript,
            language: intent.language,
            imageDataUrl: captured.imageDataUrl,
            includeVision: true,
          }).catch(() => null);
          if (observed) {
            annotations = observed.annotations;
            if (observed.visionSummary) {
              screenSummary = observed.visionSummary;
            }
          }
        }
        if (!screenSummary) {
          const parts = [
            captured.activeWindow ? `Active window: ${captured.activeWindow}` : "",
            captured.ocrText ? `Visible OCR: ${captured.ocrText.slice(0, 500)}` : "Live desktop frame captured",
          ].filter(Boolean);
          screenSummary = parts.join(" | ");
        } else if (captured.ocrText && !screenSummary.includes(captured.ocrText.slice(0, 40))) {
          screenSummary = `${screenSummary} | Visible OCR: ${captured.ocrText.slice(0, 360)}`;
        }
        actionsTaken.push({
          tool: "vision_capture",
          status: "executed",
          detail: captured.activeWindow
            ? `Captured Wayland screen & OCR from ${captured.activeWindow}`
            : "Captured Wayland screen & OCR context",
        });
      }
    }

    let replyText = "";
    let outcome: { provider: string; model: string; interrupted?: boolean } = {
      provider: "unconfigured",
      model: "none",
    };
    const conciseScreen = screenSummary ? screenSummary.slice(0, 700) : "";
    const contextPrefix = `[Skydive Floating Overlay · Active App: ${targetApp}${conciseScreen ? ` · Screen: ${conciseScreen}` : ""}]`;
    try {
      outcome = await deps.companion.streamConversation({
        messages: [
          {
            role: "user",
            content: `${contextPrefix}\nRespond concisely in 1-3 spoken sentences ready for voice playback.\n\n${transcript}`,
          },
        ],
        language: intent.language,
        includeScreenContext: Boolean(screenSummary),
        allowLocalContext: Boolean(screenSummary) || deps.companion.isLocalAgentConnected(),
        activeWindowHint: targetApp,
        screenContext: screenOcr || conciseScreen || undefined,
        onDelta: (delta) => {
          replyText += delta;
        },
      });
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      console.warn(`[skydive] streamConversation failed gracefully (${targetApp}): ${msg}`);
    }

    if (!replyText.trim() && !outcome.interrupted) {
      if (screenSummary) {
        replyText = screenSummary;
      } else {
        const activeAi = await deps.companion.getActiveAiProvider();
        replyText =
          `Heard "${transcript.slice(0, 120)}" for ${targetApp}, ` +
          `but no live AI provider answered right now (checked ${activeAi.activeProvider}).`;
      }
    }

    const proposedAction = extractProposedActionCommand(replyText, transcript);
    if (proposedAction) {
      deps.companion.setPendingProposedAction(conversationId, proposedAction);
    }

    deps.auditLogger.record({
      userId,
      category: "desktop",
      action: "skydive_conversation",
      status: "ok",
      detail: `${targetApp} (${intent.category}, ${outcome.provider})`,
      ip: req.ip,
    });

    if (screenOcr) {
      taskCtx.extractedText = redactSecrets(screenOcr).slice(0, 4000);
    }
    recordStep(taskCtx, "conversation", targetApp, replyText.trim().slice(0, 120) || transcript.slice(0, 120), "executed");

    state.status = "speaking";
    state.updatedAt = Date.now();
    return res.json({
      ok: true,
      reply_text: replyText.trim(),
      actions_taken: actionsTaken,
      target_app: targetApp,
      needs_confirmation: false,
      screen_captured: Boolean(screenSummary),
      annotations,
      pacing_mode: state.pacingMode,
      task_context: {
        conversation_id: taskCtx.conversationId,
        active_window: taskCtx.activeWindow,
        extracted_text: taskCtx.extractedText,
        last_action: taskCtx.lastAction,
        pacing_mode: taskCtx.pacingMode,
        last_grounding: taskCtx.lastGrounding,
        step_history: taskCtx.stepHistory,
      },
      stage: "completed",
    });
  });

  return {
    router,
    getState: () => ({ ...state }),
  };
}
