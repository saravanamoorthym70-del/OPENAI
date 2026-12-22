import { Router, type Request, type Response } from "express";
import { classifyIntent, detectAutonomousScreenContext } from "./intentRouter.ts";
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

export interface SkydiveState {
  active: boolean;
  status: "idle" | "listening" | "thinking" | "acting" | "speaking" | "awaiting_confirmation";
  activeWindow: string;
  conversationId: string;
  updatedAt: number;
}

export interface SkydiveRouterDeps {
  companion: CompanionRuntime;
  auditLogger: AuditLogger;
  getUserId: (req: Request) => string;
  recordUltronAction?: (tool: string, args: Record<string, unknown>, result: string, channel?: string) => void;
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
    updatedAt: Date.now(),
  };

  router.get("/status", async (_req: Request, res: Response) => {
    const detectedWindow = await deps.companion.getActiveWindowTitle().catch(() => null);
    if (detectedWindow) {
      state.activeWindow = detectedWindow;
    }
    const agent = deps.companion.getLocalAgentStatus();
    const pending = deps.companion.getPendingApprovals();
    const wakeWord = await deps.companion.getWakeWordStatus().catch(() => ({ state: "unavailable" }));

    res.json({
      active: state.active,
      status: pending.length > 0 && state.active ? "awaiting_confirmation" : state.status,
      active_window: state.activeWindow || detectedWindow || "Active Desktop App",
      local_agent_connected: agent.connected,
      ydotool_ready: agent.connected,
      desktop_session: agent.desktopSession,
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
    const conversationId =
      typeof req.body?.conversation_id === "string" && req.body.conversation_id.trim()
        ? req.body.conversation_id.trim().slice(0, 120)
        : state.conversationId;

    const detectedWindow = await deps.companion.getActiveWindowTitle().catch(() => null);
    const targetApp =
      (typeof req.body?.active_window === "string" && req.body.active_window.trim()) ||
      detectedWindow ||
      state.activeWindow ||
      "Active Desktop App";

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
      actionsTaken.push({
        tool: out.tool || "approval_gate",
        status: out.executed ? "executed" : out.ok ? "skipped" : "failed",
        detail: out.detail,
        args: out.args,
      });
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

    // 1. Voice confirmation/cancellation ("confirm" / "cancel" / "aamam" / "venda")
    const voiceApproval = await deps.companion.resolvePendingApprovalByVoice(transcript);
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

    const intent = classifyIntent(transcript);

    // 2. Direct voice desktop action routed into the active app via local agent / safety gate
    if (intent.intent === "desktop_action" || intent.desktopCommand) {
      state.status = "acting";
      const report = await deps.companion.executeVoiceDesktopCommand(transcript);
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
        stage: report.finalStage,
      });
    }

    // 3. Explicit destructive phrasing outside parsed tools still enforces confirmation
    if (EXPLICIT_DESTRUCTIVE_RE.test(transcript)) {
      state.status = "awaiting_confirmation";
      state.updatedAt = Date.now();
      return res.json({
        ok: true,
        reply_text: `That request looks high-risk for ${targetApp}: "${transcript.slice(0, 90)}". Please rephrase as an explicit safe step or cancel.`,
        actions_taken: [
          {
            tool: "safety_gate",
            status: "pending_confirmation",
            detail: "Blocked high-risk phrasing pending explicit confirmation.",
          },
        ],
        target_app: targetApp,
        needs_confirmation: true,
        stage: "awaiting_confirmation",
      });
    }

    // 4. Screen / context-driven continuation inside target_app
    const autoCtx = detectAutonomousScreenContext(transcript);
    const shouldObserveScreen =
      includeScreen ||
      autoCtx.triggered ||
      intent.intent === "screen_understanding";

    let screenSummary = "";
    if (shouldObserveScreen && (deps.companion.isLocalAgentConnected() || screenFrame)) {
      const observed = await deps.companion.observeScreenContext({
        prompt: transcript,
        language: intent.language,
        imageDataUrl: screenFrame,
        includeVision: Boolean(screenFrame) || deps.companion.getScreenStatus().geminiVisionAuthorized,
      });
      annotations = observed.annotations;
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

    let replyText = "";
    const contextPrefix = `[Skydive Floating Overlay · Active App: ${targetApp}${screenSummary ? ` · Screen: ${screenSummary.slice(0, 600)}` : ""}]`;
    const outcome = await deps.companion.streamConversation({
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
      onDelta: (delta) => {
        replyText += delta;
      },
    });

    if (!replyText.trim() && !outcome.interrupted) {
      if (screenSummary) {
        replyText = screenSummary;
      } else {
        const activeAi = await deps.companion.getActiveAiProvider();
        replyText =
          `Heard "${transcript.slice(0, 120)}" for ${targetApp}, ` +
          `but no live AI provider is configured right now (local Ollama checked at ${activeAi.ollamaBaseUrl}).`;
      }
    }

    deps.auditLogger.record({
      userId,
      category: "desktop",
      action: "skydive_conversation",
      status: "ok",
      detail: `${targetApp} (${intent.category}, ${outcome.provider})`,
      ip: req.ip,
    });

    state.status = "speaking";
    state.updatedAt = Date.now();
    return res.json({
      ok: true,
      reply_text: replyText.trim(),
      actions_taken: actionsTaken,
      target_app: targetApp,
      needs_confirmation: false,
      annotations,
      stage: "completed",
    });
  });

  return {
    router,
    getState: () => ({ ...state }),
  };
}
