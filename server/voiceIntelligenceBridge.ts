import crypto from "node:crypto";
import {
  classifyIntent,
  detectLanguage,
  extractProposedActionCommand,
  type DetectedLanguage,
  type IntentClassification,
} from "./intentRouter.ts";
import {
  normalizeVoiceTranscript,
  parseReliabilityVoiceCommand,
  parseVoiceApprovalDecision,
  parseVoiceControlCommand,
  type ParsedDesktopVoiceCommand,
} from "./voiceCommandRouter.ts";
import { redactSecrets } from "./safety.ts";
import {
  normalizeUaePacingMode,
  parseUaePacingCommand,
  type UaeApprovalRecord,
  type UaePacingMode,
  type UaeTaskRecord,
  type UaeTaskStep,
  type UniversalActionEngine,
} from "./universalActionEngine.ts";
import type { HealthReport, ReliabilityEngine } from "./reliabilityEngine.ts";
import type { ProviderDiagnosticResult, ReadinessEngine } from "./readinessEngine.ts";

export type VoiceInteractionMode = "voice" | "text" | "companion" | "skydive";

export interface UnifiedPendingApprovalSummary {
  source: "uae" | "desktop";
  taskId?: string;
  approvalId: string;
  toolId: string;
  scope: string;
  reason: string;
  actionHash?: string;
}

export interface UnifiedVoiceContext {
  conversationId: string;
  userId: string;
  currentTaskId: string | null;
  activeUaeExecution: {
    taskId: string;
    status: string;
    progress: number;
    currentStepLabel: string | null;
  } | null;
  pendingApproval: UnifiedPendingApprovalSummary | null;
  lastFailure: {
    taskId: string;
    category: string;
    summary: string;
    ts: number;
  } | null;
  lastRecoveryResult: {
    taskId: string;
    outcome: string;
    detail: string;
    ts: number;
  } | null;
  currentApplicationContext: string | null;
  interactionMode: VoiceInteractionMode;
  pacingMode: UaePacingMode;
  languagePreference: DetectedLanguage;
  previousUserMessage?: string;
  previousAssistantMessage?: string;
  pendingProposedCommand?: ParsedDesktopVoiceCommand | null;
  updatedAt: number;
}

export type VoiceRoutingTarget =
  | "conversation"
  | "uae"
  | "desktop"
  | "reliability"
  | "approval"
  | "interrupt"
  | "clarification";

export type VoicePermissionStatus =
  | "allowed"
  | "not_required"
  | "approval_required"
  | "approved"
  | "rejected"
  | "denied";

export type VoiceVerificationStatus =
  | "verified"
  | "failed"
  | "unverified"
  | "pending"
  | "not_applicable";

export interface UnifiedVoiceResponse {
  ok: boolean;
  recognized_text: string;
  detected_language: DetectedLanguage;
  detected_intent: string;
  routing_target: VoiceRoutingTarget;
  task_id: string | null;
  execution_status: string;
  permission_status: VoicePermissionStatus;
  verification_status: VoiceVerificationStatus;
  spoken_response: string;
  conversationId: string;
  context: UnifiedVoiceContext;
  stop_speech?: boolean;
  barge_in_redirected?: boolean;
  duplicate?: boolean;
  suppressedReason?: string;
  plan?: UaeTaskStep[];
  pendingApprovals?: UaeApprovalRecord[];
  task?: UaeTaskRecord;
  provider?: string;
  health?: HealthReport;
  providers?: ProviderDiagnosticResult[];
  recovery?: unknown;
}

export interface VoiceIntelligenceBridgeDeps {
  uaeEngine: UniversalActionEngine;
  reliabilityEngine: ReliabilityEngine;
  readinessEngine?: ReadinessEngine;
  runConversation?: (params: {
    userId: string;
    transcript: string;
    language: DetectedLanguage;
    context: UnifiedVoiceContext;
    signal?: AbortSignal;
  }) => Promise<{ text: string; provider: string; model?: string }>;
  onStopSpeech?: (userId: string, reason: string) => Promise<{ cancelledDesktopApprovals?: number } | void> | void;
  getActiveApplicationContext?: (userId: string) => Promise<string | null> | string | null;
  resolveDesktopApproval?: (
    userId: string,
    approvalId: string,
    decision: "approve" | "reject",
    actionHash?: string,
  ) => Promise<{ ok: boolean; executed: boolean; detail: string }>;
  transcriptDedupWindowMs?: number;
  interruptedMutationGuardMs?: number;
}

function localizedMessage(
  lang: DetectedLanguage,
  messages: { en: string; ta: string; tanglish: string },
): string {
  if (lang === "ta-IN") return messages.ta;
  if (lang === "ta-Latn") return messages.tanglish;
  return messages.en;
}

export class VoiceIntelligenceBridge {
  private readonly deps: VoiceIntelligenceBridgeDeps;
  private readonly contexts = new Map<string, UnifiedVoiceContext>();
  private readonly latestConversationByUser = new Map<string, string>();
  private readonly recentTranscripts = new Map<string, { text: string; ts: number; taskId: string | null; response: UnifiedVoiceResponse }>();
  private readonly interruptedMutatingTranscripts = new Map<string, { text: string; ts: number; taskId: string }>();
  private readonly dedupWindowMs: number;
  private readonly interruptedGuardMs: number;

  constructor(deps: VoiceIntelligenceBridgeDeps) {
    this.deps = deps;
    this.dedupWindowMs = Math.max(500, Math.min(30_000, deps.transcriptDedupWindowMs ?? 4_000));
    this.interruptedGuardMs = Math.max(5_000, Math.min(300_000, deps.interruptedMutationGuardMs ?? 60_000));
  }

  private contextKey(userId: string, conversationId: string): string {
    return `${userId}:${conversationId}`;
  }

  private cloneContext(ctx: UnifiedVoiceContext): UnifiedVoiceContext {
    return {
      ...ctx,
      activeUaeExecution: ctx.activeUaeExecution ? { ...ctx.activeUaeExecution } : null,
      pendingApproval: ctx.pendingApproval ? { ...ctx.pendingApproval } : null,
      lastFailure: ctx.lastFailure ? { ...ctx.lastFailure } : null,
      lastRecoveryResult: ctx.lastRecoveryResult ? { ...ctx.lastRecoveryResult } : null,
    };
  }

  getContext(userId: string, conversationId?: string): UnifiedVoiceContext | null {
    const cid = conversationId?.trim() || this.latestConversationByUser.get(userId);
    if (!cid) return null;
    const found = this.contexts.get(this.contextKey(userId, cid));
    if (!found || found.userId !== userId) return null;
    this.syncContextFromEngines(found);
    return this.cloneContext(found);
  }

  getOrCreateContext(
    userId: string,
    conversationId?: string,
    defaults?: {
      interactionMode?: VoiceInteractionMode;
      languagePreference?: DetectedLanguage;
      pacingMode?: UaePacingMode;
    },
  ): UnifiedVoiceContext {
    const cid =
      conversationId?.trim() ||
      this.latestConversationByUser.get(userId) ||
      `conv_${crypto.randomBytes(5).toString("hex")}`;
    const key = this.contextKey(userId, cid);
    let ctx = this.contexts.get(key);
    if (!ctx) {
      ctx = {
        conversationId: cid,
        userId,
        currentTaskId: null,
        activeUaeExecution: null,
        pendingApproval: null,
        lastFailure: null,
        lastRecoveryResult: null,
        currentApplicationContext: null,
        interactionMode: defaults?.interactionMode ?? "voice",
        pacingMode: defaults?.pacingMode ?? this.deps.uaeEngine.getPacingMode(userId),
        languagePreference: defaults?.languagePreference ?? "en-IN",
        updatedAt: Date.now(),
      };
      this.contexts.set(key, ctx);
    } else {
      if (defaults?.interactionMode) ctx.interactionMode = defaults.interactionMode;
      if (defaults?.languagePreference) ctx.languagePreference = defaults.languagePreference;
      if (defaults?.pacingMode) ctx.pacingMode = defaults.pacingMode;
    }
    this.latestConversationByUser.set(userId, cid);
    this.syncContextFromEngines(ctx);
    return ctx;
  }

  private syncContextFromEngines(ctx: UnifiedVoiceContext): void {
    const uaeCtx = this.deps.uaeEngine.getContext(ctx.userId);
    ctx.pacingMode = uaeCtx.pacingMode;
    if (uaeCtx.currentApp && !ctx.currentApplicationContext) {
      ctx.currentApplicationContext = uaeCtx.currentApp;
    }
    const targetTaskId = ctx.currentTaskId || uaeCtx.activeTaskId;
    if (targetTaskId) {
      const task = this.deps.uaeEngine.getTask(targetTaskId, ctx.userId);
      if (task) {
        ctx.currentTaskId = task.taskId;
        const currentStep = task.currentStepId
          ? task.steps.find((s) => s.id === task.currentStepId) ?? null
          : null;
        ctx.activeUaeExecution =
          task.status === "running" ||
          task.status === "queued" ||
          task.status === "paused" ||
          task.status === "awaiting_approval"
            ? {
                taskId: task.taskId,
                status: task.status,
                progress: task.progress,
                currentStepLabel: currentStep?.label ?? null,
              }
            : null;

        const pending = task.pendingApprovals.find((a) => a.status === "pending");
        if (pending) {
          ctx.pendingApproval = {
            source: "uae",
            taskId: task.taskId,
            approvalId: pending.id,
            toolId: pending.toolId,
            scope: pending.scope,
            reason: pending.reason,
            actionHash: pending.actionHash,
          };
        } else if (ctx.pendingApproval?.source === "uae" && ctx.pendingApproval.taskId === task.taskId) {
          ctx.pendingApproval = null;
        }
      }
    }
    ctx.updatedAt = Date.now();
  }

  shouldHandoffToUae(rawText: string, classification?: IntentClassification): { handoff: boolean; reason: string } {
    const text = normalizeVoiceTranscript(rawText);
    if (!text) return { handoff: false, reason: "Empty input." };

    if (parseVoiceControlCommand(text) || parseReliabilityVoiceCommand(text) || parseVoiceApprovalDecision(text)) {
      return { handoff: false, reason: "Control, reliability, or approval command handled directly." };
    }

    const intent = classification ?? classifyIntent(text);
    if (intent.intent === "conversation" || intent.intent === "ambiguous") {
      return { handoff: false, reason: `Intent "${intent.intent}" remains on conversation/clarification path.` };
    }
    if (intent.intent === "mixed_task" || intent.intent === "developer_task") {
      return { handoff: true, reason: intent.reason || `Multi-step or engineering intent (${intent.intent}) routed to UAE.` };
    }
    if (intent.intent === "desktop_action" && (intent.desktopCommand?.steps?.length ?? 0) >= 2) {
      return { handoff: true, reason: "Compound desktop command with multiple steps routed to UAE." };
    }
    return { handoff: false, reason: `Single-step intent (${intent.intent}) does not require multi-step UAE handoff.` };
  }

  private isTaskMutating(task: UaeTaskRecord | null): boolean {
    if (!task) return false;
    return task.steps.some((s) => s.mutating);
  }

  private verifyCompletedTask(task: UaeTaskRecord): { verified: boolean; reason?: string } {
    if (task.status !== "completed") {
      return { verified: false, reason: `Task status is ${task.status}.` };
    }
    const executedSteps = task.steps.filter((s) => s.status !== "skipped");
    if (executedSteps.length === 0) {
      return { verified: false, reason: "No steps were verified." };
    }
    const unverifiedStep = executedSteps.find((s) => !s.verification || !s.verification.verified);
    if (unverifiedStep) {
      return {
        verified: false,
        reason: `Step "${unverifiedStep.label}" could not verify its execution result.`,
      };
    }
    return { verified: true };
  }

  private recordInterruptedMutationIfNeeded(userId: string, task: UaeTaskRecord | null): void {
    if (!task || !this.isTaskMutating(task)) return;
    const normalizedGoal = normalizeVoiceTranscript(task.goal).toLowerCase();
    if (!normalizedGoal) return;
    this.interruptedMutatingTranscripts.set(`${userId}:${normalizedGoal}`, {
      text: normalizedGoal,
      ts: Date.now(),
      taskId: task.taskId,
    });
  }

  async interruptActive(userId: string, options?: { conversationId?: string; stopAll?: boolean; reason?: string }): Promise<{
    stoppedTasks: number;
    cancelledJobs: number;
    task: UaeTaskRecord | null;
    context: UnifiedVoiceContext;
  }> {
    const ctx = this.getOrCreateContext(userId, options?.conversationId);
    const reason = options?.reason || (options?.stopAll ? "Emergency voice stop" : "User interrupted task");
    let stoppedTasks = 0;
    let cancelledJobs = 0;
    let affectedTask: UaeTaskRecord | null = null;

    if (options?.stopAll) {
      // Record any currently active mutating tasks before cancellation so stale repeats never auto-restart them
      for (const t of this.deps.uaeEngine.listTasks(userId, 50)) {
        if (t.status === "running" || t.status === "queued" || t.status === "paused" || t.status === "awaiting_approval") {
          this.recordInterruptedMutationIfNeeded(userId, t);
          affectedTask = affectedTask || t;
        }
      }
      const stopped = this.deps.uaeEngine.stopAll(userId);
      stoppedTasks = stopped.stoppedTasks;
      cancelledJobs = stopped.cancelledJobs;
    } else if (ctx.currentTaskId) {
      const existing = this.deps.uaeEngine.getTask(ctx.currentTaskId, userId);
      if (existing && (existing.status === "running" || existing.status === "queued" || existing.status === "paused" || existing.status === "awaiting_approval")) {
        this.recordInterruptedMutationIfNeeded(userId, existing);
        const res = this.deps.uaeEngine.stopTask(existing.taskId, userId);
        if (res.ok && res.task) {
          affectedTask = res.task;
          stoppedTasks = 1;
        }
      }
    }

    ctx.pendingApproval = null;
    ctx.pendingProposedCommand = null;
    ctx.activeUaeExecution = null;
    await this.deps.onStopSpeech?.(userId, reason);
    this.syncContextFromEngines(ctx);

    return {
      stoppedTasks,
      cancelledJobs,
      task: affectedTask,
      context: this.cloneContext(ctx),
    };
  }

  async processTurn(params: {
    userId: string;
    transcript: string;
    conversationId?: string;
    interactionMode?: VoiceInteractionMode;
    pacingMode?: UaePacingMode;
    languageOverride?: DetectedLanguage;
    projectId?: string;
    signal?: AbortSignal;
    autoStartUae?: boolean;
  }): Promise<UnifiedVoiceResponse> {
    const rawText = String(params.transcript || "");
    const recognizedText = redactSecrets(normalizeVoiceTranscript(rawText));
    const detectedLang = params.languageOverride || detectLanguage(rawText);
    if (params.pacingMode) {
      this.deps.uaeEngine.setPacingMode(params.userId, normalizeUaePacingMode(params.pacingMode));
    }
    const ctx = this.getOrCreateContext(params.userId, params.conversationId, {
      interactionMode: params.interactionMode ?? "voice",
      languagePreference: detectedLang,
      pacingMode: params.pacingMode ? normalizeUaePacingMode(params.pacingMode) : undefined,
    });

    // Optional live window context refresh (safe, never stores screenshots)
    if (this.deps.getActiveApplicationContext) {
      try {
        const appCtx = await this.deps.getActiveApplicationContext(params.userId);
        if (appCtx) ctx.currentApplicationContext = appCtx;
      } catch {
        // Non-fatal
      }
    }

    const buildResp = (
      partial: Omit<UnifiedVoiceResponse, "recognized_text" | "detected_language" | "conversationId" | "context">,
    ): UnifiedVoiceResponse => {
      this.syncContextFromEngines(ctx);
      ctx.previousUserMessage = recognizedText || rawText.trim();
      ctx.previousAssistantMessage = partial.spoken_response;
      ctx.updatedAt = Date.now();
      return {
        ...partial,
        recognized_text: recognizedText || rawText.trim(),
        detected_language: detectedLang,
        conversationId: ctx.conversationId,
        context: this.cloneContext(ctx),
      };
    };

    if (!recognizedText) {
      return buildResp({
        ok: false,
        detected_intent: "CLARIFICATION_REQUIRED",
        routing_target: "clarification",
        task_id: null,
        execution_status: "needs_clarification",
        permission_status: "not_required",
        verification_status: "not_applicable",
        spoken_response: localizedMessage(detectedLang, {
          en: "I did not catch that clearly. Please repeat your request.",
          ta: "நீங்கள் சொன்னது தெளிவாகக் கேட்கவில்லை. தயவுசெய்து மீண்டும் சொல்லுங்கள்.",
          tanglish: "Neenga sonnadhu clear-aa kekkala. Konjam thirumba sollunga.",
        }),
      });
    }

    // 1. PRIORITY INTERRUPTIONS & TASK CONTROL (never suppressed as duplicate!)
    const controlCmd = parseVoiceControlCommand(recognizedText);
    if (controlCmd) {
      if (controlCmd.kind === "stop_speech") {
        await this.deps.onStopSpeech?.(params.userId, "Voice stop speech command");
        return buildResp({
          ok: true,
          detected_intent: "VOICE_CONTROL",
          routing_target: "interrupt",
          task_id: ctx.currentTaskId,
          execution_status: "speech_stopped",
          permission_status: "not_required",
          verification_status: "verified",
          stop_speech: true,
          spoken_response: "",
        });
      }

      if (controlCmd.kind === "stop_all" || controlCmd.kind === "stop_task") {
        const stopAll = controlCmd.kind === "stop_all";
        const stopped = await this.interruptActive(params.userId, {
          conversationId: ctx.conversationId,
          stopAll,
          reason: stopAll ? "Voice emergency stop" : "Voice stop current task",
        });
        const spoken =
          stopAll
            ? localizedMessage(detectedLang, {
                en: `Emergency stop triggered. Cancelled ${stopped.stoppedTasks} task(s) and ${stopped.cancelledJobs} job(s).`,
                ta: `அவசர நிறுத்தம் செயல்படுத்தப்பட்டது. ${stopped.stoppedTasks} வேலை(கள்) நிறுத்தப்பட்டன.`,
                tanglish: `Emergency stop panniten. ${stopped.stoppedTasks} task(s) stop aachuchu.`,
              })
            : stopped.stoppedTasks > 0
              ? localizedMessage(detectedLang, {
                  en: `Stopped task ${stopped.task?.taskId ?? ctx.currentTaskId}. Pending mutating steps were cancelled.`,
                  ta: "தற்போதைய வேலை நிறுத்தப்பட்டது. நிலுவையில் இருந்த மாற்றங்கள் ரத்து செய்யப்பட்டன.",
                  tanglish: "Current task stop panniten. Pending changes cancel aachuchu.",
                })
              : localizedMessage(detectedLang, {
                  en: "Speech stopped. There is no active task running right now.",
                  ta: "பேச்சு நிறுத்தப்பட்டது. தற்போது இயங்கும் வேலை எதுவும் இல்லை.",
                  tanglish: "Speech stop panniten. Ippo active-aa endha task-um illa.",
                });

        return buildResp({
          ok: true,
          detected_intent: "VOICE_CONTROL",
          routing_target: "interrupt",
          task_id: stopped.task?.taskId ?? ctx.currentTaskId,
          execution_status: "cancelled",
          permission_status: "not_required",
          verification_status: "verified",
          stop_speech: true,
          task: stopped.task ?? undefined,
          spoken_response: spoken,
        });
      }

      if (controlCmd.kind === "pause_task") {
        if (!ctx.currentTaskId) {
          return buildResp({
            ok: false,
            detected_intent: "VOICE_CONTROL",
            routing_target: "interrupt",
            task_id: null,
            execution_status: "not_applicable",
            permission_status: "not_required",
            verification_status: "not_applicable",
            spoken_response: localizedMessage(detectedLang, {
              en: "There is no active task to pause.",
              ta: "நிறுத்தி வைக்க தற்போது எந்த வேலையும் இல்லை.",
              tanglish: "Pause panna active task edhum illa.",
            }),
          });
        }
        const paused = this.deps.uaeEngine.pauseTask(ctx.currentTaskId, params.userId);
        return buildResp({
          ok: paused.ok,
          detected_intent: "VOICE_CONTROL",
          routing_target: "interrupt",
          task_id: ctx.currentTaskId,
          execution_status: paused.ok ? "paused" : "failed",
          permission_status: "not_required",
          verification_status: paused.ok ? "verified" : "failed",
          task: paused.task,
          spoken_response: paused.ok
            ? localizedMessage(detectedLang, {
                en: `Paused task ${ctx.currentTaskId}.`,
                ta: "வேலை தற்காலிகமாக நிறுத்தி வைக்கப்பட்டது.",
                tanglish: "Task pause panniten.",
              })
            : paused.error || "Could not pause the task.",
        });
      }

      if (controlCmd.kind === "resume_task") {
        if (!ctx.currentTaskId) {
          return buildResp({
            ok: false,
            detected_intent: "VOICE_CONTROL",
            routing_target: "uae",
            task_id: null,
            execution_status: "not_applicable",
            permission_status: "not_required",
            verification_status: "not_applicable",
            spoken_response: localizedMessage(detectedLang, {
              en: "There is no paused task to resume.",
              ta: "தொடர தற்காலிகமாக நிறுத்தப்பட்ட வேலை எதுவும் இல்லை.",
              tanglish: "Resume panna paused task edhum illa.",
            }),
          });
        }
        const resumed = this.deps.uaeEngine.resumeTask(ctx.currentTaskId, params.userId);
        return buildResp({
          ok: resumed.ok,
          detected_intent: "VOICE_CONTROL",
          routing_target: "uae",
          task_id: ctx.currentTaskId,
          execution_status: resumed.ok ? resumed.task?.status || "running" : "blocked",
          permission_status: resumed.error?.toLowerCase().includes("approval") ? "approval_required" : "allowed",
          verification_status: resumed.ok ? "pending" : "failed",
          task: resumed.task,
          spoken_response: resumed.ok
            ? localizedMessage(detectedLang, {
                en: `Resumed task ${ctx.currentTaskId}.`,
                ta: "வேலை மீண்டும் தொடரப்பட்டது.",
                tanglish: "Task resume panniten.",
              })
            : resumed.error || "Cannot resume this task.",
        });
      }
    }

    // 2. PENDING APPROVAL DECISION (only if an actual approval is pending for THIS user)
    this.syncContextFromEngines(ctx);
    const approvalDecision = parseVoiceApprovalDecision(recognizedText);
    if (approvalDecision && ctx.pendingApproval) {
      const pending = ctx.pendingApproval;
      if (pending.source === "uae" && pending.taskId) {
        const decided = this.deps.uaeEngine.decideApproval({
          taskId: pending.taskId,
          approvalId: pending.approvalId,
          userId: params.userId,
          decision: approvalDecision,
          runAfterApprove: false,
        });
        if (!decided.ok) {
          return buildResp({
            ok: false,
            detected_intent: "APPROVAL_DECISION",
            routing_target: "approval",
            task_id: pending.taskId,
            execution_status: decided.status === 403 ? "blocked" : "failed",
            permission_status: decided.status === 403 ? "denied" : "rejected",
            verification_status: "failed",
            spoken_response: decided.error || "Approval decision could not be applied.",
          });
        }
        if (approvalDecision === "reject") {
          ctx.pendingApproval = null;
          return buildResp({
            ok: true,
            detected_intent: "APPROVAL_DECISION",
            routing_target: "approval",
            task_id: pending.taskId,
            execution_status: "cancelled",
            permission_status: "rejected",
            verification_status: "verified",
            task: decided.task,
            spoken_response: localizedMessage(detectedLang, {
              en: `Cancelled "${pending.toolId}" as requested.`,
              ta: "உங்கள் கோரிக்கையின்படி செயல் ரத்து செய்யப்பட்டது.",
              tanglish: "Action reject panniten, execute aagala.",
            }),
          });
        }
        const ran = await this.deps.uaeEngine.runTask(pending.taskId, params.userId);
        const verifiedCheck = ran ? this.verifyCompletedTask(ran) : { verified: false, reason: "Task missing." };
        const stillAwaiting = ran?.status === "awaiting_approval";
        return buildResp({
          ok: Boolean(ran && (verifiedCheck.verified || stillAwaiting)),
          detected_intent: "APPROVAL_DECISION",
          routing_target: "approval",
          task_id: pending.taskId,
          execution_status: ran?.status || "failed",
          permission_status: stillAwaiting ? "approval_required" : "approved",
          verification_status: verifiedCheck.verified ? "verified" : stillAwaiting ? "pending" : "failed",
          task: ran ?? undefined,
          pendingApprovals: ran?.pendingApprovals.filter((a) => a.status === "pending"),
          spoken_response: verifiedCheck.verified
            ? localizedMessage(detectedLang, {
                en: `Approved and verified: ${ran!.summary}`,
                ta: `அனுமதிக்கப்பட்டு சரிபார்க்கப்பட்டது: ${ran!.summary}`,
                tanglish: `Approve aagi verify aachuchu: ${ran!.summary}`,
              })
            : stillAwaiting
              ? `Approved step, waiting for next confirmation in task ${pending.taskId}.`
              : `Approved action did not complete cleanly: ${ran?.errors[0] || verifiedCheck.reason || "verification failed"}`,
        });
      }

      if (pending.source === "desktop" && this.deps.resolveDesktopApproval) {
        const res = await this.deps.resolveDesktopApproval(
          params.userId,
          pending.approvalId,
          approvalDecision,
          pending.actionHash,
        );
        ctx.pendingApproval = null;
        return buildResp({
          ok: res.ok,
          detected_intent: "APPROVAL_DECISION",
          routing_target: "approval",
          task_id: pending.taskId ?? null,
          execution_status: res.executed ? "completed" : approvalDecision === "reject" ? "cancelled" : "failed",
          permission_status: approvalDecision === "approve" ? "approved" : "rejected",
          verification_status: res.executed || approvalDecision === "reject" ? "verified" : "failed",
          spoken_response: res.detail,
        });
      }
    }

    // 3. RELIABILITY VOICE COMMANDS (unified with ReliabilityEngine & ReadinessEngine)
    const reliabilityCmd = parseReliabilityVoiceCommand(recognizedText);
    if (reliabilityCmd) {
      const targetTaskId =
        ctx.currentTaskId ||
        this.deps.reliabilityEngine.listFailures(params.userId, 1)[0]?.task_id ||
        null;

      if (reliabilityCmd.kind === "health") {
        let providerDiagnostics: ProviderDiagnosticResult[] | undefined;
        if (this.deps.readinessEngine) {
          providerDiagnostics = await this.deps.readinessEngine.runProviderDiagnostics({ liveMetadataProbe: false });
        }
        const report = this.deps.reliabilityEngine.runDiagnostics(params.userId);
        const providerLine = providerDiagnostics
          ? providerDiagnostics.map((p) => `${p.provider}=${p.state}`).join(", ")
          : "provider details unavailable";

        return buildResp({
          ok: true,
          detected_intent: "RELIABILITY_COMMAND",
          routing_target: "reliability",
          task_id: targetTaskId,
          execution_status: "completed",
          permission_status: "not_required",
          verification_status: "verified",
          health: report,
          providers: providerDiagnostics,
          spoken_response: localizedMessage(detectedLang, {
            en: `System health is ${report.overallStatus}. Providers: ${providerLine}. Queue: ${report.queue.activeTasks} active, ${report.queue.failedTasks} failed.`,
            ta: `சிஸ்டம் நிலை ${report.overallStatus}. ${report.queue.activeTasks} செயலில், ${report.queue.failedTasks} தோல்வி.`,
            tanglish: `System health ${report.overallStatus}. Providers: ${providerLine}. ${report.queue.failedTasks} failed tasks.`,
          }),
        });
      }

      if (reliabilityCmd.kind === "diagnose") {
        if (!targetTaskId) {
          return buildResp({
            ok: true,
            detected_intent: "RELIABILITY_COMMAND",
            routing_target: "reliability",
            task_id: null,
            execution_status: "completed",
            permission_status: "not_required",
            verification_status: "verified",
            spoken_response: localizedMessage(detectedLang, {
              en: "No failed task was found in your history to diagnose.",
              ta: "உங்கள் வரலாற்றில் தோல்வியடைந்த வேலை எதுவும் இல்லை.",
              tanglish: "Ungaloda history-la fail aana task edhum illa.",
            }),
          });
        }
        const planned = this.deps.reliabilityEngine.planRecoveryForTask(targetTaskId, params.userId);
        if (planned.ok && planned.plan) {
          ctx.lastFailure = {
            taskId: targetTaskId,
            category: planned.plan.category,
            summary: planned.plan.steps[0] || planned.plan.strategy,
            ts: Date.now(),
          };
        }
        return buildResp({
          ok: planned.ok,
          detected_intent: "RELIABILITY_COMMAND",
          routing_target: "reliability",
          task_id: targetTaskId,
          execution_status: planned.ok ? "completed" : "failed",
          permission_status: "not_required",
          verification_status: planned.ok ? "verified" : "failed",
          recovery: planned.plan,
          spoken_response:
            planned.ok && planned.plan
              ? localizedMessage(detectedLang, {
                  en: `Task ${targetTaskId} failed with ${planned.plan.category}. Recommended strategy: ${planned.plan.strategy}. ${planned.plan.steps[0] || ""}`,
                  ta: `வேலை ${targetTaskId} தோல்வி காரணம்: ${planned.plan.category}. பரிந்துரை: ${planned.plan.strategy}.`,
                  tanglish: `Task ${targetTaskId} fail aana kaaranam ${planned.plan.category}. Next step: ${planned.plan.strategy}.`,
                })
              : planned.error || "No failed step found for that task.",
        });
      }

      if (reliabilityCmd.kind === "recover") {
        if (!targetTaskId) {
          return buildResp({
            ok: false,
            detected_intent: "RELIABILITY_COMMAND",
            routing_target: "reliability",
            task_id: null,
            execution_status: "not_applicable",
            permission_status: "not_required",
            verification_status: "not_applicable",
            spoken_response: "There is no failed task in your history to recover.",
          });
        }
        const rec = await this.deps.reliabilityEngine.executeRecovery(targetTaskId, params.userId);
        ctx.lastRecoveryResult = {
          taskId: targetTaskId,
          outcome: rec.outcome,
          detail: rec.detail,
          ts: Date.now(),
        };
        return buildResp({
          ok: rec.ok,
          detected_intent: "RELIABILITY_COMMAND",
          routing_target: "reliability",
          task_id: targetTaskId,
          execution_status: rec.outcome,
          permission_status:
            rec.status === 403 ? "denied" : rec.status === 409 ? "approval_required" : "allowed",
          verification_status: rec.ok ? "verified" : "failed",
          recovery: rec,
          spoken_response: rec.detail,
        });
      }

      if (reliabilityCmd.kind === "rollback") {
        if (!targetTaskId) {
          return buildResp({
            ok: false,
            detected_intent: "RELIABILITY_COMMAND",
            routing_target: "reliability",
            task_id: null,
            execution_status: "not_applicable",
            permission_status: "not_required",
            verification_status: "not_applicable",
            spoken_response: "There is no task available to roll back.",
          });
        }
        const rb = await this.deps.reliabilityEngine.rollbackWithVerification(targetTaskId, params.userId);
        ctx.lastRecoveryResult = {
          taskId: targetTaskId,
          outcome: rb.rollbackStatus,
          detail: rb.detail,
          ts: Date.now(),
        };
        return buildResp({
          ok: rb.ok,
          detected_intent: "RELIABILITY_COMMAND",
          routing_target: "reliability",
          task_id: targetTaskId,
          execution_status: rb.rollbackStatus,
          permission_status: "allowed",
          verification_status: rb.ok ? "verified" : "failed",
          recovery: rb,
          spoken_response: rb.detail,
        });
      }
    }

    // 3b. ADAPTIVE PACING MODE COMMANDS ("switch to deliberate mode", "use high speed mode")
    const requestedPacing = parseUaePacingCommand(recognizedText);
    if (requestedPacing) {
      this.deps.uaeEngine.setPacingMode(params.userId, requestedPacing);
      ctx.pacingMode = requestedPacing;
      return buildResp({
        ok: true,
        detected_intent: "PACING_MODE_UPDATED",
        routing_target: "uae",
        task_id: ctx.currentTaskId,
        execution_status: "completed",
        permission_status: "not_required",
        verification_status: "verified",
        spoken_response: localizedMessage(detectedLang, {
          en: `Switched execution pacing to ${requestedPacing.replace("_", " ")} mode.`,
          ta: `செயல் வேகம் ${requestedPacing} நிலைக்கு மாற்றப்பட்டது.`,
          tanglish: `Execution pacing ${requestedPacing} mode-ku maathitten.`,
        }),
      });
    }

    // 4. INTERRUPTED MUTATING TRANSCRIPT & RAPID DUPLICATE TRANSCRIPT SUPPRESSION
    const normalizedLower = recognizedText.toLowerCase();
    const interruptedMut = this.interruptedMutatingTranscripts.get(`${params.userId}:${normalizedLower}`);
    if (interruptedMut && Date.now() - interruptedMut.ts <= this.interruptedGuardMs) {
      return buildResp({
        ok: false,
        detected_intent: "DUPLICATE_SUPPRESSED",
        routing_target: "interrupt",
        task_id: interruptedMut.taskId,
        execution_status: "suppressed",
        permission_status: "approval_required",
        verification_status: "not_applicable",
        duplicate: true,
        suppressedReason: "Stale transcript matches a recently interrupted mutating operation and will not auto-restart.",
        spoken_response: localizedMessage(detectedLang, {
          en: "That previous mutating operation was interrupted, so I will not restart it automatically. Give a fresh command if you want to start over.",
          ta: "முன்பு நிறுத்தப்பட்ட மாற்றும் செயலை தானாக மீண்டும் தொடங்க மாட்டேன்.",
          tanglish: "Munnadi stop panna mutating task-a automatic-aa thirumba start panna maatten.",
        }),
      });
    }

    const recentDup = this.recentTranscripts.get(params.userId);
    if (
      recentDup &&
      recentDup.text === normalizedLower &&
      Date.now() - recentDup.ts <= this.dedupWindowMs &&
      recentDup.response.routing_target !== "conversation"
    ) {
      return {
        ...recentDup.response,
        duplicate: true,
        suppressedReason: "Duplicate voice transcript within deduplication window.",
        context: this.cloneContext(ctx),
      };
    }

    // 5. INTENT CLASSIFICATION + CONTEXT RESOLUTION
    const intent = classifyIntent(recognizedText, {
      previousAssistantMessage: ctx.previousAssistantMessage,
      previousUserMessage: ctx.previousUserMessage,
      pendingProposedCommand: ctx.pendingProposedCommand,
    });

    // 6a. CLARIFICATION REQUIRED
    if (intent.intent === "ambiguous") {
      const resp = buildResp({
        ok: false,
        detected_intent: intent.category,
        routing_target: "clarification",
        task_id: null,
        execution_status: "needs_clarification",
        permission_status: "not_required",
        verification_status: "not_applicable",
        spoken_response:
          intent.clarificationPrompt ||
          "Could you clarify which app, file, or action you would like me to perform?",
      });
      return resp;
    }

    // 6a-sec. DIRECT LEVEL-3 RESTRICTED COMMAND GUARD (never falls through to conversation)
    if (
      /^(?:sudo\s+|su\s+|pkexec\s+|doas\s+|rm\s+-rf\s+\/|mkfs(?:\.|\s)|dd\s+if=|chmod\s+(?:-R\s+)?777\s+\/|:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:)/i.test(
        recognizedText,
      )
    ) {
      return buildResp({
        ok: false,
        detected_intent: "RESTRICTED_ACTION",
        routing_target: "uae",
        task_id: null,
        execution_status: "blocked",
        permission_status: "denied",
        verification_status: "failed",
        spoken_response: localizedMessage(detectedLang, {
          en: "Blocked (LEVEL 3 RESTRICTED): this system-destructive or privilege-escalation operation is permanently restricted.",
          ta: "தடுக்கப்பட்டது (LEVEL 3 RESTRICTED): இந்த ஆபத்தான செயல் நிரந்தரமாக தடை செய்யப்பட்டுள்ளது.",
          tanglish: "Block panniten (LEVEL 3 RESTRICTED): indha dangerous operation permanently restricted.",
        }),
      });
    }

    // 6b. ORDINARY CONVERSATION (MUST NEVER trigger UAE/desktop execution)
    if (intent.intent === "conversation") {
      let replyText = "";
      let usedProvider = "builtin";
      if (this.deps.runConversation) {
        try {
          const out = await this.deps.runConversation({
            userId: params.userId,
            transcript: recognizedText,
            language: detectedLang,
            context: this.cloneContext(ctx),
            signal: params.signal,
          });
          replyText = out.text;
          usedProvider = out.provider;
        } catch (err) {
          replyText = `Unable to reach AI conversation provider: ${redactSecrets(err instanceof Error ? err.message : "unknown error")}`;
          usedProvider = "unavailable";
        }
      } else {
        replyText = localizedMessage(detectedLang, {
          en: `Understood: "${recognizedText}". Ask a question or give a desktop or engineering command anytime.`,
          ta: `"${recognizedText}" என்று புரிந்தது. கேள்வி கேளுங்கள் அல்லது பணி சொல்லுங்கள்.`,
          tanglish: `"${recognizedText}" nu purinjithu. Kelvi kelunga illa task sollunga.`,
        });
      }

      const proposed = extractProposedActionCommand(replyText, recognizedText);
      ctx.pendingProposedCommand = proposed;

      return buildResp({
        ok: usedProvider !== "unavailable",
        detected_intent: intent.category,
        routing_target: "conversation",
        task_id: null,
        execution_status: usedProvider === "unavailable" ? "failed" : "completed",
        permission_status: "not_required",
        verification_status: "not_applicable",
        provider: usedProvider,
        spoken_response: replyText,
      });
    }

    // 6c. ACTIONABLE EXECUTION -> UAE ORCHESTRATION (multi-step, desktop, developer, screen, web research)
    // Mid-task barge-in steering: if an active UAE task is currently running/queued, cancel it cleanly first.
    let bargeInRedirected = false;
    if (ctx.currentTaskId) {
      const activePrev = this.deps.uaeEngine.getTask(ctx.currentTaskId, params.userId);
      if (activePrev && (activePrev.status === "running" || activePrev.status === "queued")) {
        this.deps.uaeEngine.stopTask(activePrev.taskId, params.userId);
        await this.deps.onStopSpeech?.(params.userId, `Barge-in redirected by new command (${activePrev.taskId})`);
        bargeInRedirected = true;
      }
    }

    const handoff = this.shouldHandoffToUae(recognizedText, intent);
    const created = this.deps.uaeEngine.createTask({
      userId: params.userId,
      projectId: params.projectId || "global",
      goal: recognizedText,
      source: params.interactionMode === "voice" || params.interactionMode === "skydive" ? "voice" : "text",
      pacingMode: ctx.pacingMode,
      autoStart: false,
    });

    if (!created.ok) {
      return buildResp({
        ok: false,
        detected_intent: intent.category,
        routing_target: handoff.handoff ? "uae" : "desktop",
        task_id: null,
        execution_status: "failed",
        permission_status: "not_required",
        verification_status: "failed",
        spoken_response: created.error,
      });
    }

    ctx.currentTaskId = created.task.taskId;
    if (created.duplicate) {
      const dupTask = created.task;
      return buildResp({
        ok: dupTask.status !== "failed",
        detected_intent: intent.category,
        routing_target: handoff.handoff ? "uae" : "desktop",
        task_id: dupTask.taskId,
        execution_status: dupTask.status,
        permission_status: dupTask.pendingApprovals.some((a) => a.status === "pending")
          ? "approval_required"
          : "allowed",
        verification_status: dupTask.status === "completed" ? "verified" : "pending",
        duplicate: true,
        plan: dupTask.steps,
        task: dupTask,
        spoken_response: `Duplicate command suppressed; reusing task ${dupTask.taskId} (${dupTask.status}).`,
      });
    }

    let finalTask = created.task;
    if (params.autoStartUae !== false) {
      finalTask = (await this.deps.uaeEngine.runTask(created.task.taskId, params.userId)) || created.task;
    }

    const pendingApprovals = finalTask.pendingApprovals.filter((a) => a.status === "pending");
    const blockedStep = finalTask.steps.find((s) => s.status === "blocked");
    const failedStep = finalTask.steps.find((s) => s.status === "failed");
    const verificationCheck = this.verifyCompletedTask(finalTask);

    let permissionStatus: VoicePermissionStatus = "allowed";
    if (blockedStep?.failureClass === "permission_denied") permissionStatus = "denied";
    else if (finalTask.status === "awaiting_approval" || pendingApprovals.length > 0) permissionStatus = "approval_required";

    let verificationStatus: VoiceVerificationStatus = "unverified";
    if (verificationCheck.verified) verificationStatus = "verified";
    else if (finalTask.status === "awaiting_approval" || finalTask.status === "queued" || finalTask.status === "running") {
      verificationStatus = "pending";
    } else if (finalTask.status === "failed" || blockedStep || failedStep) {
      verificationStatus = "failed";
    }

    if (failedStep || blockedStep) {
      const firstErr = failedStep?.error || blockedStep?.error || finalTask.errors[0] || "Execution failed.";
      ctx.lastFailure = {
        taskId: finalTask.taskId,
        category: failedStep?.failureClass || blockedStep?.failureClass || "ERROR",
        summary: redactSecrets(firstErr).slice(0, 240),
        ts: Date.now(),
      };
    }

    // Strict honesty rule: NEVER announce success unless verification succeeded!
    let spokenResponse: string;
    if (verificationCheck.verified) {
      spokenResponse = localizedMessage(detectedLang, {
        en: `Completed and verified (${finalTask.steps.length} step${finalTask.steps.length === 1 ? "" : "s"}): ${finalTask.summary}`,
        ta: `செயல்படுத்தப்பட்டு சரிபார்க்கப்பட்டது: ${finalTask.summary}`,
        tanglish: `Complete aagi verify aachuchu: ${finalTask.summary}`,
      });
    } else if (finalTask.status === "awaiting_approval" && pendingApprovals.length > 0) {
      const firstPending = pendingApprovals[0];
      if (firstPending.toolId === "download_file") {
        const urlStr = typeof firstPending.args?.url === "string" ? firstPending.args.url : "the requested URL";
        let sourceHost = urlStr;
        try {
          sourceHost = new URL(urlStr).hostname || urlStr;
        } catch {
          // keep urlStr
        }
        const item = typeof firstPending.args?.filename === "string" && firstPending.args.filename.trim()
          ? firstPending.args.filename.trim()
          : urlStr;
        spokenResponse = localizedMessage(detectedLang, {
          en: `I need to download ${item} from ${sourceHost} into ~/Downloads. Say confirm to proceed or cancel to skip.`,
          ta: `${item} கோப்பை ~/Downloads-ல் பதிவிறக்க உங்கள் அனுமதி தேவை. தொடர "சரி" என்றோ ரத்து செய்ய "வேண்டாம்" என்றோ சொல்லுங்கள்.`,
          tanglish: `${item}-ah ~/Downloads-la download panna confirm pannunga. "aamam" illa "venda" nu sollunga.`,
        });
      } else if (firstPending.toolId === "install_package") {
        const pkg = typeof firstPending.args?.packageName === "string"
          ? firstPending.args.packageName
          : typeof firstPending.args?.package === "string"
            ? firstPending.args.package
            : "the package";
        spokenResponse = localizedMessage(detectedLang, {
          en: `I need permission to install package "${pkg}". Say confirm to proceed or cancel to skip.`,
          ta: `"${pkg}" தொகுப்பை நிறுவ உங்கள் அனுமதி தேவை. தொடர "சரி" என்றோ ரத்து செய்ய "வேண்டாம்" என்றோ சொல்லுங்கள்.`,
          tanglish: `"${pkg}" package install panna confirm pannunga. "aamam" illa "venda" nu sollunga.`,
        });
      } else {
        spokenResponse = localizedMessage(detectedLang, {
          en: `Planned ${finalTask.steps.length} step(s). Waiting for your confirmation before executing "${firstPending.toolId}" (${firstPending.scope}). Say "confirm" to proceed or "cancel" to reject.`,
          ta: `"${firstPending.toolId}" செயலை இயக்கும் முன் உங்கள் அனுமதி தேவை. தொடர "சரி" என்றோ ரத்து செய்ய "வேண்டாம்" என்றோ சொல்லுங்கள்.`,
          tanglish: `"${firstPending.toolId}" step execute panradhukku munnadi confirm pannunga. "aamam" illa "venda" nu sollunga.`,
        });
      }
    } else if (blockedStep) {
      spokenResponse = redactSecrets(blockedStep.error || "Action blocked by Permission Manager.");
    } else if (failedStep) {
      spokenResponse = redactSecrets(failedStep.error || finalTask.errors[0] || "Task execution failed.");
    } else if (finalTask.status === "queued") {
      spokenResponse = `Planned ${finalTask.steps.length} step(s) in task ${finalTask.taskId}.`;
    } else {
      spokenResponse = verificationCheck.reason || `Task ended with status "${finalTask.status}" (not fully verified).`;
    }

    const resp = buildResp({
      ok: verificationCheck.verified || finalTask.status === "awaiting_approval" || finalTask.status === "queued",
      detected_intent: intent.category,
      routing_target: handoff.handoff ? "uae" : "desktop",
      task_id: finalTask.taskId,
      execution_status: finalTask.status,
      permission_status: permissionStatus,
      verification_status: verificationStatus,
      barge_in_redirected: bargeInRedirected || undefined,
      plan: finalTask.steps,
      pendingApprovals,
      task: finalTask,
      spoken_response: spokenResponse,
    });

    this.recentTranscripts.set(params.userId, {
      text: normalizedLower,
      ts: Date.now(),
      taskId: finalTask.taskId,
      response: resp,
    });

    return resp;
  }
}
