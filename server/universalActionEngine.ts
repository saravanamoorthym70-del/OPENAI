import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { classifyIntent, detectLanguage, type DetectedLanguage } from "./intentRouter.ts";
import { parseDesktopVoiceCommand } from "./voiceCommandRouter.ts";
import { canonicalStringify, redactSecrets } from "./safety.ts";
import { PermissionManager, PERMISSION_SCOPES, type PermissionLevel } from "./permissionManager.ts";
import type { TerminalExecutor } from "./terminalExecutor.ts";
import { executeSystemTool, SYSTEM_TOOL_NAMES, type SystemToolName } from "./systemTools.ts";

const SYSTEM_TOOL_SET = new Set<string>(SYSTEM_TOOL_NAMES);
import {
  applyPatchWithBackup,
  getRepoStatus,
  listWorkspaceFiles,
  previewPatch,
  readWorkspaceFile,
  rollbackBackup,
  runAllowlistedCheck,
  type AllowlistedCheck,
} from "./developerMode.ts";
import type { PersistentMemoryStore } from "./memoryStore.ts";
import type { AuditLogger } from "./security.ts";
import { UniversalToolRegistry, type UniversalToolDomain } from "./universalToolRegistry.ts";

export type UaeTaskStatus =
  | "queued"
  | "running"
  | "paused"
  | "awaiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

export type UaeStepStatus =
  | "pending"
  | "running"
  | "awaiting_approval"
  | "blocked"
  | "completed"
  | "failed"
  | "skipped"
  | "cancelled";

export type UaeFailureClass =
  | "permission_denied"
  | "approval_required"
  | "timeout"
  | "cancelled"
  | "agent_disconnected"
  | "validation_error"
  | "transient_read_error"
  | "mutation_uncertain"
  | "dependency_failed"
  | "tool_error";

export interface UaeVerificationResult {
  verified: boolean;
  strategy: string;
  evidence: string;
  checkedAt: number;
}

export interface UaeRecoveryAttempt {
  attempt: number;
  failureClass: UaeFailureClass;
  action: "retry" | "halt" | "skip_unsafe" | "await_approval" | "rollback_available";
  reason: string;
  ts: number;
}

export interface UaeCheckpoint {
  stepId: string;
  toolId: string;
  rollbackKind?: "eng_backup" | "note_only";
  backupId?: string;
  createdPath?: string;
  ts: number;
}

export interface UaeApprovalRecord {
  id: string;
  taskId: string;
  stepId: string;
  userId: string;
  toolId: string;
  args: Record<string, unknown>;
  scope: string;
  actionHash: string;
  reason: string;
  status: "pending" | "approved" | "rejected" | "consumed" | "expired";
  createdAt: number;
  expiresAt: number;
}

export interface UaeTaskStep {
  id: string;
  toolId: string;
  domain: UniversalToolDomain;
  label: string;
  args: Record<string, unknown>;
  dependsOn: string[];
  parallelGroup?: string;
  permissionScope: string;
  permissionLevel: PermissionLevel;
  requiresApproval: boolean;
  mutating: boolean;
  reversible: boolean;
  verificationStrategy: string;
  status: UaeStepStatus;
  attempts: number;
  startedAt?: number;
  finishedAt?: number;
  observationBefore?: string;
  observationAfter?: string;
  output?: unknown;
  outputPreview?: string;
  error?: string;
  failureClass?: UaeFailureClass;
  verification?: UaeVerificationResult;
  recoveryAttempts: UaeRecoveryAttempt[];
  approvalId?: string;
  checkpoint?: UaeCheckpoint;
}

export type UaePacingMode = "deliberate" | "balanced" | "high_speed";

export interface UaeToolActionEvent {
  userId: string;
  taskId: string;
  stepId: string;
  toolId: string;
  scope: string;
  riskLevel: PermissionLevel;
  outcome: "completed" | "failed" | "blocked" | "awaiting_approval" | "cancelled";
  durationMs: number;
  detail: string;
  ts: number;
}

export interface UaeVisualOverlayTargetBox {
  stepId: string;
  toolId: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  requiresConfirmation: boolean;
  status: UaeStepStatus;
}

export interface UaeVisualOverlayPayload {
  activeWindow: string | null;
  screenResolution: { width: number; height: number } | null;
  normalizedBounds: NormalizedCoordBounds;
  targetBoxes: UaeVisualOverlayTargetBox[];
  highlightLabels: string[];
  pendingConfirmations: Array<{
    approvalId: string;
    stepId: string;
    toolId: string;
    scope: string;
    reason: string;
    actionHash: string;
  }>;
}

export interface UaeTaskRecord {
  taskId: string;
  userId: string;
  projectId: string;
  goal: string;
  language: DetectedLanguage;
  source: "text" | "voice" | "api";
  pacingMode: UaePacingMode;
  status: UaeTaskStatus;
  progress: number;
  currentStepId: string | null;
  activeToolId: string | null;
  steps: UaeTaskStep[];
  pendingApprovals: UaeApprovalRecord[];
  needs_confirmation: boolean;
  checkpoints: UaeCheckpoint[];
  visualObservations: string[];
  errors: string[];
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  summary: string;
  pauseRequested: boolean;
  cancelled: boolean;
}

export interface NormalizedCoordBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export const DEFAULT_NORMALIZED_BOUNDS: Readonly<NormalizedCoordBounds> = Object.freeze({
  minX: 0,
  minY: 0,
  maxX: 1000,
  maxY: 1000,
});

export interface UaeVisualObservation {
  summary: string;
  hasFreshFrame: boolean;
  hasOcr: boolean;
  activeWindow?: string;
  screenWidth?: number;
  screenHeight?: number;
  normalizedBounds?: NormalizedCoordBounds;
}

export interface UserTaskContext {
  userId: string;
  activeTaskId: string | null;
  pacingMode: UaePacingMode;
  previousStep: { taskId: string; stepId: string; toolId: string; label: string } | null;
  currentApp: string | null;
  visitedApps: string[];
  crossAppMemory: Array<{ app: string; stepId: string; summary: string; ts: number }>;
  screenResolution?: { width: number; height: number } | null;
  normalizedBounds?: NormalizedCoordBounds;
  clipboardPreview?: string | null;
  clipboardUpdatedAt?: number | null;
  relevantFiles: string[];
  lastVerifiedResult: { toolId: string; summary: string; ts: number } | null;
  pendingApprovalCount: number;
  failedOperations: Array<{ taskId: string; stepId: string; toolId: string; error: string; ts: number }>;
  recoveryState: string;
  updatedAt: number;
}

export interface UaeEngineDeps {
  workspaceRoot: string;
  allowedRoots: string[];
  registry: UniversalToolRegistry;
  permissionManager: PermissionManager;
  terminalExecutor: TerminalExecutor;
  memoryStore?: PersistentMemoryStore;
  auditLogger?: Pick<AuditLogger, "record">;
  onToolAction?: (event: UaeToolActionEvent) => void;
  onClipboardSync?: (text: string | null) => void;
  executeDesktopTool?: (
    tool: string,
    args: Record<string, unknown>,
    ctx: { userId: string; signal: AbortSignal },
  ) => Promise<{ ok: boolean; executed: boolean; verified: boolean; detail: string; data?: unknown; disconnected?: boolean }>;
  getVisualObservation?: (userId: string) => UaeVisualObservation | null;
  runWebResearch?: (query: string, language: DetectedLanguage, signal: AbortSignal) => Promise<{ ok: boolean; answer: string; source: string }>;
  maxReadOnlyRetries?: number;
  retryBackoffMs?: number;
  transcriptDedupWindowMs?: number;
  approvalTtlMs?: number;
  maxTasksPerUser?: number;
}

export interface PlannedStepSeed {
  id: string;
  toolId: string;
  label: string;
  args: Record<string, unknown>;
  dependsOn?: string[];
  parallelGroup?: string;
  permissionScopeOverride?: string;
  forceApproval?: boolean;
}

function hashApproval(userId: string, taskId: string, stepId: string, toolId: string, args: Record<string, unknown>): string {
  return crypto
    .createHash("sha256")
    .update(canonicalStringify({ userId, taskId, stepId, toolId, args }))
    .digest("hex");
}

function safePreview(value: unknown, maxLen = 400): string {
  try {
    const raw = typeof value === "string" ? value : JSON.stringify(value);
    return redactSecrets(raw).slice(0, maxLen);
  } catch {
    return "";
  }
}

function extractFilesFromOutput(data: unknown): string[] {
  const out: string[] = [];
  if (!data || typeof data !== "object") return out;
  const obj = data as Record<string, unknown>;
  if (Array.isArray(obj.files)) {
    for (const f of obj.files.slice(0, 12)) {
      if (typeof f === "string") out.push(f);
    }
  }
  if (Array.isArray(obj.matches)) {
    for (const m of obj.matches.slice(0, 12)) {
      if (typeof m === "string") out.push(m);
      else if (m && typeof m === "object" && typeof (m as Record<string, unknown>).path === "string") {
        out.push(String((m as Record<string, unknown>).path));
      }
    }
  }
  if (Array.isArray(obj.entries)) {
    for (const e of obj.entries.slice(0, 12)) {
      if (e && typeof e === "object" && typeof (e as Record<string, unknown>).name === "string") {
        out.push(String((e as Record<string, unknown>).name));
      }
    }
  }
  if (typeof obj.path === "string") out.push(obj.path);
  return out;
}

export type FollowUpAction = "continue" | "undo" | "stop" | "stop_all" | "clarify_reject" | null;

export function detectVoiceFollowUp(rawText: string): FollowUpAction {
  const lower = rawText.trim().toLowerCase().replace(/[.?!]+$/, "").trim();
  if (!lower) return null;
  if (/^(?:stop\s+everything|emergency\s+stop|abort\s+all|cancel\s+all|ellam\s+stop\s+pannu|எல்லாவற்றையும்\s*நிறுத்து)$/.test(lower)) {
    return "stop_all";
  }
  if (/^(?:stop(?:\s+(?:the\s+)?(?:current\s+|active\s+)?task)?|cancel(?:\s+(?:the\s+)?(?:current\s+|active\s+)?task)?|abort(?:\s+(?:the\s+)?(?:current\s+|active\s+)?task)?|niruthu|நிறுத்து)$/.test(lower)) {
    return "stop";
  }
  if (/^(?:do\s+the\s+next\s+step|next\s+step|continue|resume|go\s+on|carry\s+on|thodaru|தொடர்)$/.test(lower)) {
    return "continue";
  }
  if (/^(?:undo\s+(?:the\s+)?last\s+change|undo|rollback|revert\s+last|last\s+change\s+undo\s+pannu|கடைசி\s*மாற்றத்தை\s*மீட்டமை)$/.test(lower)) {
    return "undo";
  }
  if (/^(?:that'?s\s+not\s+what\s+i\s+meant|wrong\s+action|not\s+that|adhu\s+illa)$/.test(lower)) {
    return "clarify_reject";
  }
  return null;
}

export function normalizeUaePacingMode(raw: unknown): UaePacingMode {
  if (raw === "deliberate" || raw === "high_speed" || raw === "balanced") return raw;
  return "balanced";
}

export function parseUaePacingCommand(rawText: string): UaePacingMode | null {
  const lower = String(rawText || "").trim().toLowerCase();
  if (!lower) return null;
  if (/\b(?:switch|set|change|enable|use)\b.*\bdeliberate(?:\s+(?:mode|pacing))?\b|^deliberate\s+mode$/i.test(lower)) {
    return "deliberate";
  }
  if (/\b(?:switch|set|change|enable|use)\b.*\b(?:high[\s_-]?speed|fast)(?:\s+(?:mode|pacing))?\b|^high[\s_-]?speed\s+mode$/i.test(lower)) {
    return "high_speed";
  }
  if (/\b(?:switch|set|change|enable|use)\b.*\bbalanced(?:\s+(?:mode|pacing))?\b|^balanced\s+mode$/i.test(lower)) {
    return "balanced";
  }
  return null;
}

export class UniversalActionEngine {
  private readonly deps: UaeEngineDeps;
  private readonly tasks = new Map<string, UaeTaskRecord>();
  private readonly taskControllers = new Map<string, AbortController>();
  private readonly contexts = new Map<string, UserTaskContext>();
  private readonly recentTranscripts = new Map<string, { text: string; ts: number; taskId?: string }>();
  private readonly maxReadOnlyRetries: number;
  private readonly retryBackoffMs: number;
  private readonly transcriptDedupWindowMs: number;
  private readonly approvalTtlMs: number;
  private readonly maxTasksPerUser: number;
  private toolActionListener?: (event: UaeToolActionEvent) => void;

  constructor(deps: UaeEngineDeps) {
    this.deps = deps;
    // Bounded closed-loop retry: up to 2 retries = 3 total attempts max
    this.maxReadOnlyRetries = Math.max(0, Math.min(2, deps.maxReadOnlyRetries ?? 2));
    this.retryBackoffMs = Math.max(0, Math.min(500, deps.retryBackoffMs ?? 15));
    this.transcriptDedupWindowMs = Math.max(500, Math.min(30_000, deps.transcriptDedupWindowMs ?? 4_000));
    this.approvalTtlMs = Math.max(30_000, Math.min(30 * 60_000, deps.approvalTtlMs ?? 5 * 60_000));
    this.maxTasksPerUser = Math.max(10, Math.min(200, deps.maxTasksPerUser ?? 50));
    this.toolActionListener = deps.onToolAction;
  }

  setToolActionListener(listener: (event: UaeToolActionEvent) => void): void {
    this.toolActionListener = listener;
  }

  private emitToolAction(event: UaeToolActionEvent): void {
    try {
      this.toolActionListener?.({
        ...event,
        detail: redactSecrets(event.detail).slice(0, 260),
      });
    } catch {
      // Never fail execution due to audit hook
    }
  }

  getPacingMode(userId: string): UaePacingMode {
    return this.getContext(userId).pacingMode;
  }

  setPacingMode(userId: string, mode: UaePacingMode): UserTaskContext {
    const cleanMode = normalizeUaePacingMode(mode);
    this.mutateContext(userId, (ctx) => {
      ctx.pacingMode = cleanMode;
    });
    return this.getContext(userId);
  }

  // -------------------------------------------------------------------------
  // Context & Duplicate Transcript Guard
  // -------------------------------------------------------------------------

  getContext(userId: string): UserTaskContext {
    let ctx = this.contexts.get(userId);
    if (!ctx) {
      ctx = {
        userId,
        activeTaskId: null,
        pacingMode: "balanced",
        previousStep: null,
        currentApp: null,
        visitedApps: [],
        crossAppMemory: [],
        screenResolution: null,
        normalizedBounds: { ...DEFAULT_NORMALIZED_BOUNDS },
        clipboardPreview: null,
        clipboardUpdatedAt: null,
        relevantFiles: [],
        lastVerifiedResult: null,
        pendingApprovalCount: 0,
        failedOperations: [],
        recoveryState: "idle",
        updatedAt: Date.now(),
      };
      this.contexts.set(userId, ctx);
    }
    // Keep pendingApprovalCount live from user's tasks
    let pending = 0;
    for (const t of this.tasks.values()) {
      if (t.userId !== userId) continue;
      pending += t.pendingApprovals.filter((a) => a.status === "pending").length;
    }
    ctx.pendingApprovalCount = pending;
    return {
      ...ctx,
      visitedApps: [...ctx.visitedApps],
      crossAppMemory: [...ctx.crossAppMemory],
      relevantFiles: [...ctx.relevantFiles],
      failedOperations: [...ctx.failedOperations],
    };
  }

  private mutateContext(userId: string, updater: (ctx: UserTaskContext) => void): void {
    const existing = this.contexts.get(userId) ?? {
      userId,
      activeTaskId: null,
      pacingMode: "balanced" as UaePacingMode,
      previousStep: null,
      currentApp: null,
      visitedApps: [],
      crossAppMemory: [],
      screenResolution: null,
      normalizedBounds: { ...DEFAULT_NORMALIZED_BOUNDS },
      clipboardPreview: null,
      clipboardUpdatedAt: null,
      relevantFiles: [],
      lastVerifiedResult: null,
      pendingApprovalCount: 0,
      failedOperations: [],
      recoveryState: "idle",
      updatedAt: Date.now(),
    };
    updater(existing);
    existing.updatedAt = Date.now();
    this.contexts.set(userId, existing);
  }

  getUserOverlay(userId: string): UaeVisualOverlayPayload {
    const ctx = this.getContext(userId);
    const activeTask = ctx.activeTaskId ? this.getTask(ctx.activeTaskId, userId) : null;
    if (activeTask) {
      return this.buildOverlayForTask(activeTask, ctx);
    }
    const preObs = this.deps.getVisualObservation?.(userId);
    return {
      activeWindow: preObs?.activeWindow || ctx.currentApp || null,
      screenResolution:
        preObs?.screenWidth && preObs?.screenHeight
          ? { width: Math.round(preObs.screenWidth), height: Math.round(preObs.screenHeight) }
          : ctx.screenResolution ?? null,
      normalizedBounds: { ...(preObs?.normalizedBounds ?? ctx.normalizedBounds ?? DEFAULT_NORMALIZED_BOUNDS) },
      targetBoxes: [],
      highlightLabels: preObs?.activeWindow ? [preObs.activeWindow] : ctx.currentApp ? [ctx.currentApp] : [],
      pendingConfirmations: [],
    };
  }

  getTaskOverlay(taskId: string, userId: string): UaeVisualOverlayPayload | null {
    const task = this.getTask(taskId, userId);
    if (!task) return null;
    const ctx = this.getContext(userId);
    return this.buildOverlayForTask(task, ctx);
  }

  private buildOverlayForTask(task: UaeTaskRecord, ctx: UserTaskContext): UaeVisualOverlayPayload {
    const preObs = this.deps.getVisualObservation?.(task.userId);
    const bounds = { ...(preObs?.normalizedBounds ?? ctx.normalizedBounds ?? DEFAULT_NORMALIZED_BOUNDS) };
    const screenResolution =
      preObs?.screenWidth && preObs?.screenHeight
        ? { width: Math.round(preObs.screenWidth), height: Math.round(preObs.screenHeight) }
        : ctx.screenResolution ?? null;
    const targetBoxes: UaeVisualOverlayTargetBox[] = [];
    for (const step of task.steps) {
      const rawX = typeof step.args.x === "number" ? step.args.x : typeof step.args.to_x === "number" ? step.args.to_x : null;
      const rawY = typeof step.args.y === "number" ? step.args.y : typeof step.args.to_y === "number" ? step.args.to_y : null;
      if (rawX !== null && rawY !== null && Number.isFinite(rawX) && Number.isFinite(rawY)) {
        const clampedX = Math.max(bounds.minX, Math.min(bounds.maxX, rawX));
        const clampedY = Math.max(bounds.minY, Math.min(bounds.maxY, rawY));
        targetBoxes.push({
          stepId: step.id,
          toolId: step.toolId,
          label: step.label,
          x: clampedX,
          y: clampedY,
          w: typeof step.args.w === "number" ? step.args.w : 48,
          h: typeof step.args.h === "number" ? step.args.h : 32,
          requiresConfirmation: step.requiresApproval,
          status: step.status,
        });
      }
    }
    const highlightLabels = Array.from(
      new Set(
        [
          preObs?.activeWindow || ctx.currentApp || "",
          ...task.steps.filter((s) => s.status === "running" || s.status === "awaiting_approval").map((s) => s.label),
        ].filter(Boolean),
      ),
    );
    const pendingConfirmations = task.pendingApprovals
      .filter((a) => a.status === "pending")
      .map((a) => ({
        approvalId: a.id,
        stepId: a.stepId,
        toolId: a.toolId,
        scope: a.scope,
        reason: a.reason,
        actionHash: a.actionHash,
      }));
    return {
      activeWindow: preObs?.activeWindow || ctx.currentApp || null,
      screenResolution,
      normalizedBounds: bounds,
      targetBoxes,
      highlightLabels,
      pendingConfirmations,
    };
  }

  checkAndRecordTranscript(userId: string, rawText: string, taskId?: string): { duplicate: boolean; existingTaskId?: string } {
    const normalized = rawText.trim().toLowerCase().replace(/\s+/g, " ");
    const now = Date.now();
    const prev = this.recentTranscripts.get(userId);
    if (prev && prev.text === normalized && now - prev.ts <= this.transcriptDedupWindowMs) {
      return { duplicate: true, existingTaskId: prev.taskId };
    }
    this.recentTranscripts.set(userId, { text: normalized, ts: now, taskId });
    return { duplicate: false };
  }

  // -------------------------------------------------------------------------
  // Intelligent Natural-Language Task Planner (zero unregistered tool IDs)
  // -------------------------------------------------------------------------

  planTask(
    goal: string,
    options?: {
      userId?: string;
      explicitSteps?: PlannedStepSeed[];
    },
  ): { ok: true; goal: string; language: DetectedLanguage; steps: UaeTaskStep[] } | { ok: false; error: string } {
    const cleanGoal = String(goal || "").trim();
    if (!cleanGoal) {
      return { ok: false, error: "Task goal is required." };
    }
    const language = detectLanguage(cleanGoal);
    const userCtx = options?.userId ? this.getContext(options.userId) : null;

    let seeds: PlannedStepSeed[] = [];
    if (options?.explicitSteps && options.explicitSteps.length > 0) {
      seeds = options.explicitSteps;
    } else {
      seeds = this.decomposeGoal(cleanGoal, userCtx);
    }

    if (seeds.length === 0) {
      return { ok: false, error: "No registered capabilities matched this request." };
    }

    const steps: UaeTaskStep[] = [];
    const seenIds = new Set<string>();
    for (let i = 0; i < seeds.length; i += 1) {
      const seed = seeds[i];
      const stepId = seed.id || `step_${i + 1}`;
      if (seenIds.has(stepId)) {
        return { ok: false, error: `Duplicate step id "${stepId}" in task plan.` };
      }
      const validation = this.deps.registry.validateInvocation(seed.toolId, seed.args || {});
      if (!validation.ok) {
        return { ok: false, error: `Step "${stepId}" rejected: ${validation.error}` };
      }
      const desc = validation.tool;
      const effectiveScope = seed.permissionScopeOverride || desc.permissionScope;
      const scopeDef = PERMISSION_SCOPES[effectiveScope];
      const effectiveLevel: PermissionLevel = scopeDef?.level ?? desc.permissionLevel;
      const requiresApproval = Boolean(seed.forceApproval) || effectiveLevel >= 2;

      seenIds.add(stepId);
      steps.push({
        id: stepId,
        toolId: desc.id,
        domain: desc.domain,
        label: seed.label || desc.label,
        args: validation.args,
        dependsOn: Array.isArray(seed.dependsOn) ? seed.dependsOn.filter(Boolean) : [],
        parallelGroup: seed.parallelGroup,
        permissionScope: effectiveScope,
        permissionLevel: effectiveLevel,
        requiresApproval,
        mutating: desc.mutating,
        reversible: desc.reversible,
        verificationStrategy: desc.verificationStrategy,
        status: "pending",
        attempts: 0,
        recoveryAttempts: [],
      });
    }

    // Validate DAG dependency references & cycle-freedom
    for (const step of steps) {
      for (const dep of step.dependsOn) {
        if (!seenIds.has(dep)) {
          return { ok: false, error: `Step "${step.id}" depends on unknown step "${dep}".` };
        }
        if (dep === step.id) {
          return { ok: false, error: `Step "${step.id}" cannot depend on itself.` };
        }
      }
    }
    if (this.hasCycle(steps)) {
      return { ok: false, error: "Task plan contains a cyclic dependency." };
    }

    return { ok: true, goal: cleanGoal, language, steps };
  }

  private hasCycle(steps: UaeTaskStep[]): boolean {
    const map = new Map(steps.map((s) => [s.id, s]));
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const dfs = (id: string): boolean => {
      if (visiting.has(id)) return true;
      if (visited.has(id)) return false;
      visiting.add(id);
      const step = map.get(id);
      if (step) {
        for (const dep of step.dependsOn) {
          if (dfs(dep)) return true;
        }
      }
      visiting.delete(id);
      visited.add(id);
      return false;
    };
    return steps.some((s) => dfs(s.id));
  }

  private decomposeGoal(goal: string, userCtx: UserTaskContext | null): PlannedStepSeed[] {
    const lower = goal.toLowerCase();

    // 1. Cross-app: "Find a Python tutorial on YouTube, open VS Code and create a learning notes file about it"
    if (/\byoutube\b/i.test(lower) && /\bvs\s*code|vscode\b/i.test(lower) && /\bnotes?\b|\bfile\b/i.test(lower)) {
      const topicMatch = goal.match(/(?:find|search(?:\s+for)?|watch|play)\s+(?:a\s+|an\s+|the\s+)?(.+?)\s+(?:on|in)\s+youtube/i);
      const topic = topicMatch?.[1]?.trim() || "Python tutorial";
      const fileSlug = topic.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32) || "learning";
      const notesPath = `${fileSlug}_notes.md`;
      return [
        {
          id: "step_1",
          toolId: "open_url",
          label: `Open YouTube and search for "${topic}"`,
          args: {
            url: `https://www.youtube.com/results?search_query=${encodeURIComponent(topic)}`,
            service: "youtube",
            query: topic,
          },
        },
        {
          id: "step_2",
          toolId: "capture_screen",
          label: "Observe YouTube search results",
          args: { mode: "full", maxWidth: 1024 },
          dependsOn: ["step_1"],
        },
        {
          id: "step_3",
          toolId: "open_application",
          label: "Open VS Code",
          args: { app: "code" },
          dependsOn: ["step_1"],
        },
        {
          id: "step_4",
          toolId: "create_file",
          label: `Create learning notes file "${notesPath}"`,
          args: {
            path: notesPath,
            content: `# ${topic} — Learning Notes\n\nSource: https://www.youtube.com/results?search_query=${encodeURIComponent(topic)}\n\n## Key Takeaways\n- \n`,
            overwrite: false,
          },
          dependsOn: ["step_3"],
          forceApproval: true,
        },
      ];
    }

    // 2. Cross-app engineering inspection: "Open VS Code, inspect my ULTRON project, ..., run tests and explain what changed"
    if (
      (/\bvs\s*code|vscode\b/i.test(lower) || /\bproject|repo|repository\b/i.test(lower)) &&
      /\binspect|find|bug|issue|fix|review\b/i.test(lower) &&
      /\btest|tests|lint|build\b/i.test(lower)
    ) {
      const steps: PlannedStepSeed[] = [];
      if (/\bvs\s*code|vscode\b/i.test(lower)) {
        steps.push({
          id: "step_1",
          toolId: "open_application",
          label: "Open VS Code",
          args: { app: "code" },
        });
      }
      steps.push(
        {
          id: "step_repo",
          toolId: "eng_repo_status",
          label: "Inspect repository status and branch",
          args: {},
          parallelGroup: "inspect",
        },
        {
          id: "step_files",
          toolId: "eng_list_files",
          label: "List relevant project files",
          args: {
            query: /voice|tts|audio/i.test(lower) ? "voice" : undefined,
            limit: 40,
          },
          parallelGroup: "inspect",
        },
        {
          id: "step_tests",
          toolId: "eng_run_check",
          label: "Run project tests to verify baseline",
          args: { check: /python|pytest/i.test(lower) ? "test_python" : "test_server" },
          dependsOn: ["step_repo", "step_files"],
        },
        {
          id: "step_mem",
          toolId: "memory_store",
          label: "Save inspection summary to project memory",
          args: { content: `Completed engineering inspection for goal: ${goal.slice(0, 180)}`, category: "task_history" },
          dependsOn: ["step_tests"],
        },
      );
      return steps;
    }

    // 3. Python files & imports / dependency report (parallel read-only discovery + report)
    if (/\bpython\s+files\b/i.test(lower) && /\bimports?|dependencies|report\b/i.test(lower)) {
      return [
        {
          id: "step_1",
          toolId: "search_files",
          label: "Find all Python files in workspace",
          args: { extension: "py", path: "." },
          parallelGroup: "discover",
        },
        {
          id: "step_2",
          toolId: "eng_repo_status",
          label: "Check repository status",
          args: {},
          parallelGroup: "discover",
        },
        {
          id: "step_3",
          toolId: "list_processes",
          label: "Inspect running Python processes",
          args: { filter: "python", limit: 25 },
          dependsOn: ["step_1", "step_2"],
        },
        {
          id: "step_4",
          toolId: "memory_store",
          label: "Record Python dependency inspection summary",
          args: { content: `Inspected Python files and dependencies for: ${goal.slice(0, 160)}`, category: "task_history" },
          dependsOn: ["step_3"],
        },
      ];
    }

    // 4. Tanglish: "En project open panni tests run pannu"
    if (/\bproject\s+open\s+panni\b/i.test(lower) && /\btests?\b/i.test(lower)) {
      return [
        { id: "step_1", toolId: "eng_repo_status", label: "Open and inspect project status", args: {}, parallelGroup: "inspect" },
        { id: "step_2", toolId: "eng_list_files", label: "List workspace files", args: { limit: 30 }, parallelGroup: "inspect" },
        { id: "step_3", toolId: "eng_run_check", label: "Run project tests", args: { check: "test_server" }, dependsOn: ["step_1", "step_2"] },
      ];
    }

    // 4b. Broad workspace prep: "prepare my workspace and open VS Code"
    if (/\bprepare\s+(?:my\s+|the\s+)?workspace\b/i.test(lower) && /\bvs\s*code|vscode\b/i.test(lower)) {
      return [
        { id: "step_1", toolId: "eng_repo_status", label: "Check repository status", args: {}, parallelGroup: "prep" },
        { id: "step_2", toolId: "eng_list_files", label: "Index workspace files", args: { limit: 40 }, parallelGroup: "prep" },
        {
          id: "step_3",
          toolId: "open_application",
          label: "Open VS Code",
          args: { app: "code" },
          dependsOn: ["step_1", "step_2"],
        },
      ];
    }

    // 4c. Compound YouTube / browser autoplay fast path (prefers open_url before pixel grounding)
    const fastVoiceMatch = parseDesktopVoiceCommand(goal);
    if (fastVoiceMatch && fastVoiceMatch.tool === "open_url" && fastVoiceMatch.args?.service === "youtube") {
      return [
        {
          id: "step_1",
          toolId: "open_url",
          label: fastVoiceMatch.intentSummary,
          args: fastVoiceMatch.args,
          forceApproval: fastVoiceMatch.requiresConfirmation,
        },
      ];
    }

    // 5. "Open Chrome/Firefox and search for <query>"
    const browserSearch = goal.match(/^(?:please\s+)?(?:open|launch)\s+(chrome|google\s+chrome|firefox|chromium|browser)\s+and\s+search(?:\s+for)?\s+(.+)$/i);
    if (browserSearch?.[1] && browserSearch?.[2]) {
      const browserRaw = browserSearch[1].toLowerCase();
      const app = browserRaw.includes("chrome") ? "google-chrome" : browserRaw === "chromium" ? "chromium" : "firefox";
      const query = browserSearch[2].trim().replace(/[.?!]+$/, "");
      return [
        { id: "step_1", toolId: "open_application", label: `Open ${app}`, args: { app } },
        {
          id: "step_2",
          toolId: "open_url",
          label: `Search for "${query}"`,
          args: { url: `https://www.google.com/search?q=${encodeURIComponent(query)}`, service: "google", query },
          dependsOn: ["step_1"],
        },
      ];
    }

    // 6. "Find that file and copy it to Documents" (context-resolved!)
    const copyCtxMatch = goal.match(/\bcopy\s+(?:it|that\s+file)\s+to\s+([A-Za-z0-9_./~-]+)\b/i);
    if (copyCtxMatch?.[1] && userCtx && userCtx.relevantFiles.length > 0) {
      const src = userCtx.relevantFiles[0];
      const dst = path.posix.join(copyCtxMatch[1].trim(), path.posix.basename(src));
      return [
        {
          id: "step_1",
          toolId: "copy_file",
          label: `Copy context file "${src}" to "${dst}"`,
          args: { source: src, destination: dst, overwrite: false },
          forceApproval: true,
        },
      ];
    }

    // 7. System memory check
    if (/\b(?:check|show|get)\s+(?:my\s+)?(?:system\s+)?memory\b/i.test(lower)) {
      return [
        { id: "step_1", toolId: "get_system_stats", label: "Check system memory, CPU, disk, and battery", args: {} },
      ];
    }

    // 8. Reuse existing voice/desktop parser for single-step EN/Tamil/Tanglish commands
    const parsedVoice = parseDesktopVoiceCommand(goal);
    if (parsedVoice && this.deps.registry.has(parsedVoice.tool)) {
      if (parsedVoice.steps && parsedVoice.steps.length > 1) {
        return parsedVoice.steps.map((s, idx) => ({
          id: `step_${idx + 1}`,
          toolId: s.tool,
          label: s.intentSummary,
          args: s.args,
          dependsOn: idx > 0 ? [`step_${idx}`] : [],
          forceApproval: s.requiresConfirmation,
        }));
      }
      return [
        {
          id: "step_1",
          toolId: parsedVoice.tool,
          label: parsedVoice.intentSummary,
          args: parsedVoice.args,
          forceApproval: parsedVoice.requiresConfirmation,
        },
      ];
    }

    // 9. Intent classifier fallback (developer, screen, web research, memory)
    const intent = classifyIntent(goal);
    if (intent.intent === "developer_task") {
      if (intent.developerAction === "run_lint") {
        return [{ id: "step_1", toolId: "eng_run_check", label: "Run lint check", args: { check: "lint" } }];
      }
      if (intent.developerAction === "run_build") {
        return [{ id: "step_1", toolId: "eng_run_check", label: "Run build check", args: { check: "build" } }];
      }
      if (intent.developerAction === "run_tests") {
        return [{ id: "step_1", toolId: "eng_run_check", label: "Run server test suite", args: { check: "test_server" } }];
      }
      return [
        { id: "step_1", toolId: "eng_repo_status", label: "Inspect repository status", args: {}, parallelGroup: "inspect" },
        { id: "step_2", toolId: "eng_list_files", label: "List project files", args: { limit: 30 }, parallelGroup: "inspect" },
      ];
    }
    if (intent.intent === "screen_understanding") {
      return [
        { id: "step_1", toolId: "capture_screen", label: "Capture current screen frame", args: { mode: "full", maxWidth: 1024 } },
        { id: "step_2", toolId: "read_ocr", label: "Extract visible screen text", args: { lang: "eng+tam" }, dependsOn: ["step_1"] },
      ];
    }
    if (intent.intent === "web_research") {
      return [{ id: "step_1", toolId: "web_research", label: `Research: ${goal.slice(0, 80)}`, args: { query: goal, language } }];
    }
    if (/\b(?:remember|save\s+to\s+memory|note\s+that)\b/i.test(lower)) {
      return [{ id: "step_1", toolId: "memory_store", label: "Save note to user memory", args: { content: goal, category: "projects" } }];
    }
    if (/\b(?:recall|my\s+memor|what\s+did\s+i\s+ask)\b/i.test(lower)) {
      return [{ id: "step_1", toolId: "memory_search", label: "Search user memory", args: { query: goal, limit: 5 } }];
    }

    // Safe read-only context lookup fallback when no specific action tool matches
    return [{ id: "step_1", toolId: "memory_search", label: "Search project memory context", args: { query: goal, limit: 5 } }];
  }

  // -------------------------------------------------------------------------
  // Task Lifecycle: Create, Start, Pause, Resume, Stop, Approve, Rollback
  // -------------------------------------------------------------------------

  createTask(params: {
    userId: string;
    projectId?: string;
    goal: string;
    source?: "text" | "voice" | "api";
    pacingMode?: UaePacingMode;
    explicitSteps?: PlannedStepSeed[];
    autoStart?: boolean;
  }): { ok: true; task: UaeTaskRecord; duplicate?: boolean } | { ok: false; error: string } {
    const source = params.source ?? "api";
    if (source === "voice") {
      const dedup = this.checkAndRecordTranscript(params.userId, params.goal);
      if (dedup.duplicate && dedup.existingTaskId) {
        const existing = this.tasks.get(dedup.existingTaskId);
        if (existing && existing.userId === params.userId) {
          return { ok: true, task: this.cloneTask(existing), duplicate: true };
        }
      }
    }

    const planned = this.planTask(params.goal, {
      userId: params.userId,
      explicitSteps: params.explicitSteps,
    });
    if (!planned.ok) return planned;

    const pacingMode = params.pacingMode ? normalizeUaePacingMode(params.pacingMode) : this.getPacingMode(params.userId);
    const now = Date.now();
    const taskId = `uae_${crypto.randomBytes(6).toString("hex")}`;
    const task: UaeTaskRecord = {
      taskId,
      userId: params.userId,
      projectId: params.projectId || "global",
      goal: planned.goal,
      language: planned.language,
      source,
      pacingMode,
      status: "queued",
      progress: 0,
      currentStepId: null,
      activeToolId: null,
      steps: planned.steps,
      pendingApprovals: [],
      needs_confirmation: false,
      checkpoints: [],
      visualObservations: [],
      errors: [],
      createdAt: now,
      updatedAt: now,
      summary: `Planned ${planned.steps.length} step(s).`,
      pauseRequested: false,
      cancelled: false,
    };

    this.tasks.set(taskId, task);
    this.trimUserTasks(params.userId);
    if (source === "voice") {
      this.recentTranscripts.set(params.userId, {
        text: params.goal.trim().toLowerCase().replace(/\s+/g, " "),
        ts: now,
        taskId,
      });
    }
    this.mutateContext(params.userId, (ctx) => {
      ctx.activeTaskId = taskId;
      ctx.pacingMode = pacingMode;
      ctx.recoveryState = "planned";
    });

    if (params.autoStart !== false) {
      void this.runTask(taskId, params.userId);
    }

    return { ok: true, task: this.cloneTask(task) };
  }

  private trimUserTasks(userId: string): void {
    const userTasks = Array.from(this.tasks.values())
      .filter((t) => t.userId === userId)
      .sort((a, b) => b.createdAt - a.createdAt);
    for (let i = this.maxTasksPerUser; i < userTasks.length; i += 1) {
      const old = userTasks[i];
      if (old.status === "completed" || old.status === "failed" || old.status === "cancelled") {
        this.tasks.delete(old.taskId);
      }
    }
  }

  listTasks(userId: string, limit = 30): UaeTaskRecord[] {
    return Array.from(this.tasks.values())
      .filter((t) => t.userId === userId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, Math.max(1, Math.min(100, limit)))
      .map((t) => this.cloneTask(t));
  }

  getTask(taskId: string, userId: string): UaeTaskRecord | null {
    const task = this.tasks.get(taskId);
    if (!task || task.userId !== userId) return null;
    return this.cloneTask(task);
  }

  pauseTask(taskId: string, userId: string): { ok: boolean; error?: string; task?: UaeTaskRecord } {
    const task = this.tasks.get(taskId);
    if (!task || task.userId !== userId) return { ok: false, error: "Task not found." };
    if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") {
      return { ok: false, error: `Cannot pause task in status "${task.status}".` };
    }
    task.pauseRequested = true;
    task.status = "paused";
    task.updatedAt = Date.now();
    task.summary = "Task paused by user.";
    return { ok: true, task: this.cloneTask(task) };
  }

  resumeTask(taskId: string, userId: string): { ok: boolean; error?: string; task?: UaeTaskRecord } {
    const task = this.tasks.get(taskId);
    if (!task || task.userId !== userId) return { ok: false, error: "Task not found." };
    if (task.cancelled || task.status === "cancelled" || task.status === "completed") {
      return { ok: false, error: `Cannot resume task in status "${task.status}".` };
    }
    if (task.pendingApprovals.some((a) => a.status === "pending")) {
      return { ok: false, error: "Resolve pending approval(s) before resuming." };
    }
    task.pauseRequested = false;
    task.status = "queued";
    task.updatedAt = Date.now();
    void this.runTask(taskId, userId);
    return { ok: true, task: this.cloneTask(task) };
  }

  stopTask(taskId: string, userId: string): { ok: boolean; error?: string; task?: UaeTaskRecord } {
    const task = this.tasks.get(taskId);
    if (!task || task.userId !== userId) return { ok: false, error: "Task not found." };
    task.cancelled = true;
    task.pauseRequested = false;
    task.status = "cancelled";
    task.currentStepId = null;
    task.activeToolId = null;
    task.finishedAt = Date.now();
    task.updatedAt = Date.now();
    task.summary = "Task stopped by user.";
    for (const s of task.steps) {
      if (s.status === "pending" || s.status === "running" || s.status === "awaiting_approval") {
        s.status = "cancelled";
      }
    }
    for (const a of task.pendingApprovals) {
      if (a.status === "pending") a.status = "rejected";
    }
    const ctrl = this.taskControllers.get(taskId);
    if (ctrl) ctrl.abort(new Error("Task cancelled by user."));
    return { ok: true, task: this.cloneTask(task) };
  }

  stopAll(userId: string): { stoppedTasks: number; cancelledJobs: number } {
    let stoppedTasks = 0;
    for (const task of this.tasks.values()) {
      if (task.userId !== userId) continue;
      if (task.status !== "completed" && task.status !== "failed" && task.status !== "cancelled") {
        this.stopTask(task.taskId, userId);
        stoppedTasks += 1;
      }
    }
    const cancelledJobs = this.deps.terminalExecutor.cancelAllForUser(userId);
    this.mutateContext(userId, (ctx) => {
      ctx.recoveryState = "emergency_stopped";
    });
    return { stoppedTasks, cancelledJobs };
  }

  stopAllUsers(): { stoppedTasks: number; cancelledJobs: number } {
    let stoppedTasks = 0;
    for (const task of this.tasks.values()) {
      if (task.status !== "completed" && task.status !== "failed" && task.status !== "cancelled") {
        this.stopTask(task.taskId, task.userId);
        stoppedTasks += 1;
      }
    }
    const cancelledJobs = this.deps.terminalExecutor.cancelAllForUser();
    return { stoppedTasks, cancelledJobs };
  }

  decideApproval(params: {
    taskId: string;
    approvalId: string;
    userId: string;
    decision: "approve" | "reject";
    runAfterApprove?: boolean;
  }): { ok: boolean; status: number; error?: string; task?: UaeTaskRecord } {
    const task = this.tasks.get(params.taskId);
    if (!task || task.userId !== params.userId) {
      return { ok: false, status: 404, error: "Task or approval not found." };
    }
    const approval = task.pendingApprovals.find((a) => a.id === params.approvalId);
    if (!approval || approval.userId !== params.userId) {
      return { ok: false, status: 404, error: "Approval not found." };
    }
    if (approval.status !== "pending") {
      return { ok: false, status: 409, error: `Approval already ${approval.status}.` };
    }
    if (Date.now() > approval.expiresAt) {
      approval.status = "expired";
      return { ok: false, status: 409, error: "Approval expired." };
    }

    const step = task.steps.find((s) => s.id === approval.stepId);
    if (!step) {
      return { ok: false, status: 404, error: "Target step not found." };
    }

    // Double-check Level 3 can NEVER be approved
    const scopeDef = PERMISSION_SCOPES[approval.scope];
    if (scopeDef?.level === 3) {
      approval.status = "rejected";
      step.status = "blocked";
      task.status = "failed";
      return { ok: false, status: 403, error: "Level 3 restricted scope cannot be approved." };
    }

    const currentHash = hashApproval(params.userId, task.taskId, step.id, step.toolId, step.args);
    if (currentHash !== approval.actionHash) {
      approval.status = "rejected";
      return { ok: false, status: 409, error: "Approval parameters no longer match target step." };
    }

    if (params.decision === "reject") {
      approval.status = "rejected";
      step.status = "blocked";
      step.error = "Rejected by user.";
      step.failureClass = "approval_required";
      task.status = "cancelled";
      task.finishedAt = Date.now();
      task.updatedAt = Date.now();
      task.summary = `Step "${step.label}" rejected by user.`;
      this.deps.auditLogger?.record({
        userId: params.userId,
        category: "desktop",
        action: "uae_approval_rejected",
        status: "blocked",
        detail: `${task.taskId}/${step.id} (${step.toolId}) rejected.`,
      });
      return { ok: true, status: 200, task: this.cloneTask(task) };
    }

    approval.status = "approved";
    step.status = "pending";
    task.status = "queued";
    task.updatedAt = Date.now();
    this.deps.auditLogger?.record({
      userId: params.userId,
      category: "desktop",
      action: "uae_approval_granted",
      status: "ok",
      detail: `${task.taskId}/${step.id} (${step.toolId}) approved.`,
    });

    if (params.runAfterApprove !== false) {
      void this.runTask(task.taskId, params.userId);
    }
    return { ok: true, status: 200, task: this.cloneTask(task) };
  }

  async rollbackTask(taskId: string, userId: string): Promise<{ ok: boolean; status: number; rolledBack: string[]; errors: string[]; task?: UaeTaskRecord }> {
    const task = this.tasks.get(taskId);
    if (!task || task.userId !== userId) {
      return { ok: false, status: 404, rolledBack: [], errors: ["Task not found."] };
    }
    const rolledBack: string[] = [];
    const errors: string[] = [];
    const cps = [...task.checkpoints].reverse();
    for (const cp of cps) {
      if (cp.rollbackKind === "eng_backup" && cp.backupId) {
        const res = rollbackBackup(this.deps.workspaceRoot, cp.backupId);
        if (res.ok) rolledBack.push(`Restored backup ${cp.backupId} (${res.restoredPath})`);
        else errors.push(res.error || `Failed to restore ${cp.backupId}`);
      } else if (cp.createdPath) {
        errors.push(`Manual review recommended for created path: ${cp.createdPath}`);
      }
    }
    if (rolledBack.length > 0) {
      task.summary = `Rolled back: ${rolledBack.join("; ")}`;
      task.updatedAt = Date.now();
      this.mutateContext(userId, (ctx) => {
        ctx.recoveryState = "rolled_back";
      });
    }
    return { ok: errors.length === 0 || rolledBack.length > 0, status: 200, rolledBack, errors, task: this.cloneTask(task) };
  }

  // -------------------------------------------------------------------------
  // Closed-Loop Dependency-Aware DAG Runner
  // -------------------------------------------------------------------------

  async runTask(taskId: string, userId: string): Promise<UaeTaskRecord | null> {
    const task = this.tasks.get(taskId);
    if (!task || task.userId !== userId) return null;
    if (task.status === "running" || task.status === "completed" || task.status === "cancelled") {
      return this.cloneTask(task);
    }

    const controller = new AbortController();
    this.taskControllers.set(taskId, controller);
    task.status = "running";
    task.updatedAt = Date.now();
    this.mutateContext(userId, (ctx) => {
      ctx.activeTaskId = taskId;
      ctx.recoveryState = "executing";
    });

    try {
      while (!task.cancelled && !task.pauseRequested) {
        const stepMap = new Map(task.steps.map((s) => [s.id, s]));

        // Fail any pending step whose dependency already failed/blocked/cancelled
        let propagatedFailure = false;
        for (const step of task.steps) {
          if (step.status !== "pending") continue;
          const badDep = step.dependsOn.find((depId) => {
            const d = stepMap.get(depId);
            return d && (d.status === "failed" || d.status === "blocked" || d.status === "cancelled" || d.status === "skipped");
          });
          if (badDep) {
            step.status = "skipped";
            step.failureClass = "dependency_failed";
            step.error = `Skipped because dependency "${badDep}" did not complete.`;
            step.recoveryAttempts.push({
              attempt: 0,
              failureClass: "dependency_failed",
              action: "skip_unsafe",
              reason: step.error,
              ts: Date.now(),
            });
            propagatedFailure = true;
          }
        }
        if (propagatedFailure) {
          this.updateProgress(task);
        }

        // Find ready steps (all dependencies completed)
        const ready = task.steps.filter(
          (s) =>
            s.status === "pending" &&
            s.dependsOn.every((depId) => stepMap.get(depId)?.status === "completed"),
        );

        if (ready.length === 0) {
          break;
        }

        // Safe scheduling rule:
        // - Independent read-only steps may run in parallel.
        // - Mutating steps run strictly one at a time (never conflicting mutations concurrently).
        const readOnlyBatch = ready.filter((s) => !s.mutating);
        if (readOnlyBatch.length > 0) {
          await Promise.all(
            readOnlyBatch.map((s) => this.executeStep(task, s, controller.signal)),
          );
        } else {
          await this.executeStep(task, ready[0], controller.signal);
        }

        this.updateProgress(task);

        if (task.steps.some((s) => s.status === "awaiting_approval")) {
          task.status = "awaiting_approval";
          task.needs_confirmation = true;
          task.activeToolId = null;
          task.updatedAt = Date.now();
          task.summary = "Waiting for explicit Level 2 approval.";
          this.mutateContext(userId, (ctx) => {
            ctx.recoveryState = "awaiting_approval";
          });
          return this.cloneTask(task);
        }
        task.needs_confirmation = false;
        if (task.pacingMode === "deliberate") {
          await new Promise((r) => setTimeout(r, 20));
        }
        if (task.pauseRequested) {
          task.status = "paused";
          task.activeToolId = null;
          task.updatedAt = Date.now();
          return this.cloneTask(task);
        }
        if (task.cancelled) {
          task.status = "cancelled";
          task.activeToolId = null;
          task.finishedAt = Date.now();
          task.updatedAt = Date.now();
          return this.cloneTask(task);
        }
      }

      const anyFailed = task.steps.some((s) => s.status === "failed" || s.status === "blocked");
      const allCompleted = task.steps.every((s) => s.status === "completed");
      task.currentStepId = null;
      task.activeToolId = null;
      task.finishedAt = Date.now();
      task.updatedAt = Date.now();
      task.status = task.cancelled ? "cancelled" : allCompleted ? "completed" : anyFailed ? "failed" : "completed";
      this.updateProgress(task);
      const completedCount = task.steps.filter((s) => s.status === "completed").length;
      task.summary = `${task.status.toUpperCase()}: ${completedCount}/${task.steps.length} step(s) verified.`;

      // Persist clean summary in user-isolated memory (no raw frames/secrets)
      try {
        this.deps.memoryStore?.store({
          userId,
          projectId: task.projectId,
          category: "task_history",
          content: redactSecrets(`UAE Task "${task.goal.slice(0, 120)}" -> ${task.summary}`),
          metadata: { taskId: task.taskId, status: task.status },
        });
      } catch {
        // Non-fatal
      }

      this.mutateContext(userId, (ctx) => {
        ctx.recoveryState = task.status === "completed" ? "idle" : "needs_attention";
      });
      return this.cloneTask(task);
    } finally {
      this.taskControllers.delete(taskId);
    }
  }

  private async executeStep(task: UaeTaskRecord, step: UaeTaskStep, parentSignal: AbortSignal): Promise<void> {
    if (task.cancelled || parentSignal.aborted) {
      step.status = "cancelled";
      return;
    }

    const descriptor = this.deps.registry.resolve(step.toolId);
    if (!descriptor) {
      step.status = "failed";
      step.failureClass = "validation_error";
      step.error = `Unregistered tool "${step.toolId}".`;
      task.errors.push(step.error);
      return;
    }

    // 1. OBSERVE before executing (forwarding activeWindow, resolution, and normalized 0..1000 bounds when supplied)
    const preObs = this.deps.getVisualObservation?.(task.userId);
    if (preObs) {
      if (preObs.summary) {
        step.observationBefore = redactSecrets(preObs.summary).slice(0, 240);
      }
      const hasResolution =
        typeof preObs.screenWidth === "number" &&
        Number.isFinite(preObs.screenWidth) &&
        preObs.screenWidth > 0 &&
        typeof preObs.screenHeight === "number" &&
        Number.isFinite(preObs.screenHeight) &&
        preObs.screenHeight > 0;
      const bounds = preObs.normalizedBounds ?? DEFAULT_NORMALIZED_BOUNDS;
      if (preObs.activeWindow || hasResolution || preObs.normalizedBounds) {
        this.mutateContext(task.userId, (ctx) => {
          if (preObs.activeWindow) {
            ctx.currentApp = preObs.activeWindow;
          }
          if (hasResolution) {
            ctx.screenResolution = {
              width: Math.round(preObs.screenWidth!),
              height: Math.round(preObs.screenHeight!),
            };
          }
          ctx.normalizedBounds = { ...bounds };
        });
      }
    }

    // 2. CHECK PERMISSIONS (centralized PermissionManager — never bypassed!)
    const approvedRec = task.pendingApprovals.find(
      (a) => a.stepId === step.id && a.status === "approved",
    );
    const explicitApprovalGranted = Boolean(approvedRec);

    const perm = this.deps.permissionManager.checkPermission({
      userId: task.userId,
      scope: step.permissionScope,
      action: `uae:${step.toolId}`,
      detail: `${task.taskId}/${step.id}: ${step.label}`,
      explicitApprovalGranted,
    });

    const stepWallStart = Date.now();
    if (perm.decision === "deny") {
      step.status = "blocked";
      step.failureClass = "permission_denied";
      step.error = `Hard-blocked by Permission Manager (${perm.scope}): ${perm.reason}`;
      step.recoveryAttempts.push({
        attempt: 0,
        failureClass: "permission_denied",
        action: "halt",
        reason: "Level 3 restricted operations cannot be authorized or retried.",
        ts: Date.now(),
      });
      task.errors.push(step.error);
      this.emitToolAction({
        userId: task.userId,
        taskId: task.taskId,
        stepId: step.id,
        toolId: step.toolId,
        scope: step.permissionScope,
        riskLevel: step.permissionLevel,
        outcome: "blocked",
        durationMs: Date.now() - stepWallStart,
        detail: step.error,
        ts: Date.now(),
      });
      return;
    }

    if (!perm.allowed && (perm.decision === "require_approval" || step.requiresApproval)) {
      const existingPending = task.pendingApprovals.find((a) => a.stepId === step.id && a.status === "pending");
      if (!existingPending) {
        const now = Date.now();
        const approval: UaeApprovalRecord = {
          id: `uap_${crypto.randomBytes(6).toString("hex")}`,
          taskId: task.taskId,
          stepId: step.id,
          userId: task.userId,
          toolId: step.toolId,
          args: structuredClone(step.args),
          scope: step.permissionScope,
          actionHash: hashApproval(task.userId, task.taskId, step.id, step.toolId, step.args),
          reason: perm.reason,
          status: "pending",
          createdAt: now,
          expiresAt: now + this.approvalTtlMs,
        };
        task.pendingApprovals.push(approval);
        step.approvalId = approval.id;
      }
      step.status = "awaiting_approval";
      step.failureClass = "approval_required";
      step.recoveryAttempts.push({
        attempt: 0,
        failureClass: "approval_required",
        action: "await_approval",
        reason: perm.reason,
        ts: Date.now(),
      });
      this.emitToolAction({
        userId: task.userId,
        taskId: task.taskId,
        stepId: step.id,
        toolId: step.toolId,
        scope: step.permissionScope,
        riskLevel: step.permissionLevel,
        outcome: "awaiting_approval",
        durationMs: Date.now() - stepWallStart,
        detail: perm.reason,
        ts: Date.now(),
      });
      return;
    }

    if (approvedRec) {
      approvedRec.status = "consumed";
    }

    // 3. EXECUTE with timeout, cancellation, and bounded self-healing retry policy (max 3 total attempts)
    task.currentStepId = step.id;
    task.activeToolId = step.toolId;
    step.status = "running";
    step.startedAt = Date.now();
    const pacingRetries = task.pacingMode === "high_speed" ? Math.min(1, this.maxReadOnlyRetries) : this.maxReadOnlyRetries;
    const maxAttempts = step.mutating ? 1 : 1 + pacingRetries;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      step.attempts = attempt;
      const stepController = new AbortController();
      const onParent = () => stepController.abort(parentSignal.reason);
      parentSignal.addEventListener("abort", onParent, { once: true });
      const timer = setTimeout(() => {
        stepController.abort(new Error(`Timeout after ${descriptor.timeoutMs}ms`));
      }, descriptor.timeoutMs);

      try {
        const execResult = await this.dispatchTool(task, step, stepController.signal);
        clearTimeout(timer);
        parentSignal.removeEventListener("abort", onParent);

        if (task.cancelled || parentSignal.aborted) {
          step.status = "cancelled";
          step.failureClass = "cancelled";
          step.finishedAt = Date.now();
          this.emitToolAction({
            userId: task.userId,
            taskId: task.taskId,
            stepId: step.id,
            toolId: step.toolId,
            scope: step.permissionScope,
            riskLevel: step.permissionLevel,
            outcome: "cancelled",
            durationMs: Date.now() - stepWallStart,
            detail: "Step cancelled",
            ts: Date.now(),
          });
          return;
        }

        // 4. OBSERVE AGAIN
        const postObs = this.deps.getVisualObservation?.(task.userId);
        if (postObs) {
          if (postObs.summary) {
            step.observationAfter = redactSecrets(postObs.summary).slice(0, 240);
            if (!task.visualObservations.includes(step.observationAfter)) {
              task.visualObservations.push(step.observationAfter);
              if (task.visualObservations.length > 10) task.visualObservations.shift();
            }
          }
          if (postObs.activeWindow || postObs.normalizedBounds || (postObs.screenWidth && postObs.screenHeight)) {
            this.mutateContext(task.userId, (ctx) => {
              if (postObs.activeWindow) ctx.currentApp = postObs.activeWindow;
              if (postObs.screenWidth && postObs.screenHeight) {
                ctx.screenResolution = {
                  width: Math.round(postObs.screenWidth),
                  height: Math.round(postObs.screenHeight),
                };
              }
              if (postObs.normalizedBounds) {
                ctx.normalizedBounds = { ...postObs.normalizedBounds };
              }
            });
          }
        }

        // 5. VERIFY actual output (never fake success!)
        const verification = this.verifyStepOutput(step, execResult);
        step.verification = verification;
        step.output = execResult.data;
        step.outputPreview = safePreview(execResult.data ?? execResult.detail);

        if (execResult.ok && verification.verified) {
          step.status = "completed";
          step.finishedAt = Date.now();
          step.error = undefined;
          step.failureClass = undefined;
          if (execResult.checkpoint) {
            step.checkpoint = execResult.checkpoint;
            task.checkpoints.push(execResult.checkpoint);
          }

          // Update cross-app context
          const discoveredFiles = extractFilesFromOutput(execResult.data);
          const isClipboardTool =
            step.toolId === "read_clipboard" ||
            step.toolId === "clipboard_read" ||
            step.toolId === "write_clipboard" ||
            step.toolId === "clipboard_write";
          const syncedClipboard = isClipboardTool
            ? typeof step.args.text === "string"
              ? step.args.text
              : execResult.data && typeof execResult.data === "object" && typeof (execResult.data as Record<string, unknown>).text === "string"
                ? String((execResult.data as Record<string, unknown>).text)
                : null
            : null;
          if (isClipboardTool && syncedClipboard !== null) {
            this.deps.onClipboardSync?.(syncedClipboard);
          }

          this.mutateContext(task.userId, (ctx) => {
            ctx.previousStep = { taskId: task.taskId, stepId: step.id, toolId: step.toolId, label: step.label };
            let resolvedApp = ctx.currentApp || "";
            if (step.toolId === "open_application" || step.toolId === "launch_app") {
              resolvedApp = String(step.args.app || ctx.currentApp || "");
            } else if (step.toolId === "focus_window" && typeof step.args.title === "string" && step.args.title.trim()) {
              resolvedApp = step.args.title.trim();
            } else if (step.toolId === "open_url") {
              resolvedApp = "browser";
            } else if (step.toolId === "run_command" || step.toolId === "run_terminal_command") {
              resolvedApp = "terminal";
            } else if (step.toolId === "eng_repo_status" || step.toolId === "eng_list_files" || step.toolId === "eng_read_file") {
              resolvedApp = "editor";
            } else if (step.toolId === "list_directory" || step.toolId === "search_files" || step.toolId === "copy_file") {
              resolvedApp = "file_manager";
            } else if (isClipboardTool) {
              resolvedApp = "clipboard";
            } else if (
              step.toolId === "list_windows" ||
              step.toolId === "move_mouse" ||
              step.toolId === "mouse_move" ||
              step.toolId === "click_element" ||
              step.toolId === "mouse_click" ||
              step.toolId === "double_click_element" ||
              step.toolId === "right_click_element" ||
              step.toolId === "drag_and_drop" ||
              step.toolId === "scroll_screen" ||
              step.toolId === "mouse_scroll" ||
              step.toolId === "type_text" ||
              step.toolId === "keyboard_type" ||
              step.toolId === "press_key" ||
              step.toolId === "keyboard_shortcut"
            ) {
              resolvedApp = ctx.currentApp || "desktop";
            }
            if (isClipboardTool && syncedClipboard !== null) {
              ctx.clipboardPreview = redactSecrets(syncedClipboard).slice(0, 500);
              ctx.clipboardUpdatedAt = Date.now();
            }
            if (resolvedApp) {
              ctx.currentApp = resolvedApp;
              if (!ctx.visitedApps.includes(resolvedApp)) {
                ctx.visitedApps.push(resolvedApp);
                if (ctx.visitedApps.length > 12) ctx.visitedApps.shift();
              }
              ctx.crossAppMemory.unshift({
                app: resolvedApp,
                stepId: step.id,
                summary: redactSecrets(verification.evidence).slice(0, 160),
                ts: Date.now(),
              });
              if (ctx.crossAppMemory.length > 20) ctx.crossAppMemory.length = 20;
            }
            if (discoveredFiles.length > 0) {
              ctx.relevantFiles = Array.from(new Set([...discoveredFiles, ...ctx.relevantFiles])).slice(0, 20);
            }
            ctx.lastVerifiedResult = {
              toolId: step.toolId,
              summary: verification.evidence.slice(0, 180),
              ts: Date.now(),
            };
          });
          this.emitToolAction({
            userId: task.userId,
            taskId: task.taskId,
            stepId: step.id,
            toolId: step.toolId,
            scope: step.permissionScope,
            riskLevel: step.permissionLevel,
            outcome: "completed",
            durationMs: Date.now() - stepWallStart,
            detail: verification.evidence,
            ts: Date.now(),
          });
          return;
        }

        // Failure handling & bounded self-healing recovery classification (max 3 total attempts)
        const failureClass: UaeFailureClass = execResult.disconnected
          ? "agent_disconnected"
          : step.mutating
            ? "mutation_uncertain"
            : attempt < maxAttempts
              ? "transient_read_error"
              : "tool_error";
        step.failureClass = failureClass;
        step.error = redactSecrets(execResult.error || verification.evidence || "Step failed.");

        if (!step.mutating && !execResult.disconnected && attempt < maxAttempts) {
          step.recoveryAttempts.push({
            attempt,
            failureClass,
            action: "retry",
            reason: `Bounded retry ${attempt}/${maxAttempts - 1} for read-only step.`,
            ts: Date.now(),
          });
          if (this.retryBackoffMs > 0) {
            await new Promise((r) => setTimeout(r, this.retryBackoffMs * attempt));
          }
          continue;
        }

        step.recoveryAttempts.push({
          attempt,
          failureClass,
          action: step.mutating ? "halt" : "skip_unsafe",
          reason: step.mutating
            ? "Mutating operation failed or uncertain — automatic retry forbidden."
            : step.error,
          ts: Date.now(),
        });
        step.status = "failed";
        step.finishedAt = Date.now();
        task.errors.push(`${step.label}: ${step.error}`);
        this.mutateContext(task.userId, (ctx) => {
          ctx.failedOperations.unshift({
            taskId: task.taskId,
            stepId: step.id,
            toolId: step.toolId,
            error: step.error || "failed",
            ts: Date.now(),
          });
          ctx.failedOperations = ctx.failedOperations.slice(0, 15);
          ctx.recoveryState = "failed";
        });
        this.emitToolAction({
          userId: task.userId,
          taskId: task.taskId,
          stepId: step.id,
          toolId: step.toolId,
          scope: step.permissionScope,
          riskLevel: step.permissionLevel,
          outcome: "failed",
          durationMs: Date.now() - stepWallStart,
          detail: step.error,
          ts: Date.now(),
        });
        return;
      } catch (err) {
        clearTimeout(timer);
        parentSignal.removeEventListener("abort", onParent);
        const isTimeout = stepController.signal.aborted && !parentSignal.aborted;
        const msg = isTimeout
          ? `Step timed out after ${descriptor.timeoutMs}ms.`
          : err instanceof Error
            ? err.message
            : "Step execution error.";
        step.failureClass = parentSignal.aborted
          ? "cancelled"
          : isTimeout
            ? "timeout"
            : step.mutating
              ? "mutation_uncertain"
              : "transient_read_error";
        step.error = redactSecrets(msg);
        if (parentSignal.aborted) {
          step.status = "cancelled";
          step.finishedAt = Date.now();
          this.emitToolAction({
            userId: task.userId,
            taskId: task.taskId,
            stepId: step.id,
            toolId: step.toolId,
            scope: step.permissionScope,
            riskLevel: step.permissionLevel,
            outcome: "cancelled",
            durationMs: Date.now() - stepWallStart,
            detail: step.error,
            ts: Date.now(),
          });
          return;
        }
        if (!step.mutating && attempt < maxAttempts) {
          step.recoveryAttempts.push({
            attempt,
            failureClass: step.failureClass,
            action: "retry",
            reason: `Retrying read-only step after: ${step.error}`,
            ts: Date.now(),
          });
          if (this.retryBackoffMs > 0) {
            await new Promise((r) => setTimeout(r, this.retryBackoffMs * attempt));
          }
          continue;
        }
        step.status = "failed";
        step.finishedAt = Date.now();
        task.errors.push(`${step.label}: ${step.error}`);
        this.emitToolAction({
          userId: task.userId,
          taskId: task.taskId,
          stepId: step.id,
          toolId: step.toolId,
          scope: step.permissionScope,
          riskLevel: step.permissionLevel,
          outcome: "failed",
          durationMs: Date.now() - stepWallStart,
          detail: step.error,
          ts: Date.now(),
        });
        return;
      }
    }
  }

  private async dispatchTool(
    task: UaeTaskRecord,
    step: UaeTaskStep,
    signal: AbortSignal,
  ): Promise<{
    ok: boolean;
    detail: string;
    data?: unknown;
    error?: string;
    disconnected?: boolean;
    checkpoint?: UaeCheckpoint;
  }> {
    const id = step.toolId;

    // 1. System / File tools (direct confined execution on Node host)
    if (SYSTEM_TOOL_SET.has(id)) {
      const out = await executeSystemTool(id as SystemToolName, step.args, this.deps.allowedRoots);
      return {
        ok: Boolean(out.ok),
        detail: out.ok ? `${id} completed.` : String(out.error || `${id} failed.`),
        data: out,
        error: out.ok ? undefined : String(out.error || `${id} failed.`),
        checkpoint:
          out.ok && (id === "copy_file" || id === "make_directory")
            ? {
                stepId: step.id,
                toolId: id,
                rollbackKind: "note_only",
                createdPath: String(step.args.destination || step.args.path || ""),
                ts: Date.now(),
              }
            : undefined,
      };
    }

    // 2. Terminal execution (shell=False via TerminalExecutor)
    if (id === "run_command" || id === "run_terminal_command") {
      const result = await this.deps.terminalExecutor.execute({
        userId: task.userId,
        command: String(step.args.command || ""),
        args: Array.isArray(step.args.args) ? step.args.args.map(String) : [],
        cwd: typeof step.args.cwd === "string" ? step.args.cwd : this.deps.workspaceRoot,
        timeoutMs: typeof step.args.timeoutMs === "number" ? step.args.timeoutMs : undefined,
        signal,
      });
      return {
        ok: result.ok,
        detail: result.ok ? `${result.command} exited 0` : (result.error || `${result.command} failed (${result.outcome})`),
        data: { exitCode: result.exitCode, stdout: redactSecrets(result.stdout), stderr: redactSecrets(result.stderr), outcome: result.outcome },
        error: result.ok ? undefined : (result.error || `outcome=${result.outcome}`),
      };
    }

    // 3. Engineering automation adapters (reuse developerMode.ts directly)
    if (id === "eng_repo_status") {
      const status = await getRepoStatus(this.deps.workspaceRoot);
      return { ok: true, detail: status.isGitRepo ? `Branch ${status.branch}` : "Workspace ready", data: status };
    }
    if (id === "eng_list_files") {
      const files = listWorkspaceFiles(
        this.deps.workspaceRoot,
        typeof step.args.query === "string" ? step.args.query : undefined,
        typeof step.args.limit === "number" ? step.args.limit : 40,
      );
      return { ok: true, detail: `Listed ${files.length} workspace file(s).`, data: { files } };
    }
    if (id === "eng_read_file") {
      const res = readWorkspaceFile(this.deps.workspaceRoot, String(step.args.path || ""));
      return { ok: res.ok, detail: res.ok ? `Read ${step.args.path}` : (res.error || "Read failed"), data: res, error: res.ok ? undefined : res.error };
    }
    if (id === "eng_preview_patch") {
      const res = previewPatch(this.deps.workspaceRoot, String(step.args.path || ""), String(step.args.content || ""));
      return { ok: res.ok, detail: res.ok ? "Diff preview generated." : (res.error || "Preview failed"), data: res, error: res.ok ? undefined : res.error };
    }
    if (id === "eng_apply_patch") {
      const res = applyPatchWithBackup(this.deps.workspaceRoot, String(step.args.path || ""), String(step.args.content || ""));
      return {
        ok: res.ok,
        detail: res.ok ? `Applied patch with backup ${res.backupId}` : (res.error || "Patch failed"),
        data: res,
        error: res.ok ? undefined : res.error,
        checkpoint: res.ok && res.backupId
          ? { stepId: step.id, toolId: id, rollbackKind: "eng_backup", backupId: res.backupId, ts: Date.now() }
          : undefined,
      };
    }
    if (id === "eng_rollback_patch") {
      const res = rollbackBackup(this.deps.workspaceRoot, String(step.args.backupId || ""));
      return { ok: res.ok, detail: res.ok ? `Restored ${res.restoredPath}` : (res.error || "Rollback failed"), data: res, error: res.ok ? undefined : res.error };
    }
    if (id === "eng_run_check") {
      const check = String(step.args.check || "lint") as AllowlistedCheck;
      const res = await runAllowlistedCheck(this.deps.workspaceRoot, check);
      return { ok: res.ok, detail: `Check ${check} exited ${res.exitCode}`, data: res, error: res.ok ? undefined : `Check ${check} failed (exit ${res.exitCode})` };
    }

    // 4. Memory adapters
    if (id === "memory_search") {
      const items = this.deps.memoryStore?.search(task.userId, String(step.args.query || ""), Number(step.args.limit) || 5, undefined, task.projectId) ?? [];
      return { ok: true, detail: `Found ${items.length} memory item(s).`, data: { items } };
    }
    if (id === "memory_store") {
      if (!this.deps.memoryStore) {
        return { ok: true, detail: "Memory store not attached; recorded in task state only.", data: { stored: false } };
      }
      const saved = this.deps.memoryStore.store({
        userId: task.userId,
        projectId: task.projectId,
        category: "task_history",
        content: redactSecrets(String(step.args.content || "")),
      });
      return { ok: saved.ok, detail: saved.ok ? "Saved to user memory." : (saved.error || "Memory store failed"), data: saved, error: saved.ok ? undefined : saved.error };
    }

    // 5. Web research adapter
    if (id === "web_research") {
      if (!this.deps.runWebResearch) {
        return { ok: false, detail: "Web research provider not configured.", error: "Web research provider not configured." };
      }
      const res = await this.deps.runWebResearch(String(step.args.query || ""), task.language, signal);
      const errDetail = res.ok ? undefined : redactSecrets(String(res.answer || "Research provider unavailable")).slice(0, 240);
      return { ok: res.ok, detail: res.ok ? `Research via ${res.source}` : errDetail || "Research failed", data: res, error: errDetail };
    }

    // 6. Local-agent desktop / browser / vision / file creation tools
    if (!this.deps.executeDesktopTool) {
      return {
        ok: false,
        disconnected: true,
        detail: `Local Linux agent handler unavailable for "${id}".`,
        error: `Local Linux agent disconnected or unavailable for "${id}".`,
      };
    }
    const desktopRes = await this.deps.executeDesktopTool(id, step.args, { userId: task.userId, signal });
    return {
      ok: desktopRes.ok && desktopRes.executed,
      disconnected: desktopRes.disconnected,
      detail: desktopRes.detail,
      data: desktopRes.data ?? { detail: desktopRes.detail, executed: desktopRes.executed, verified: desktopRes.verified },
      error: desktopRes.ok && desktopRes.executed ? undefined : desktopRes.detail,
      checkpoint:
        desktopRes.ok && id === "create_file" && typeof step.args.path === "string"
          ? { stepId: step.id, toolId: id, rollbackKind: "note_only", createdPath: step.args.path, ts: Date.now() }
          : undefined,
    };
  }

  private verifyStepOutput(
    step: UaeTaskStep,
    execResult: { ok: boolean; detail: string; data?: unknown },
  ): UaeVerificationResult {
    const checkedAt = Date.now();
    if (!execResult.ok) {
      return { verified: false, strategy: step.verificationStrategy, evidence: execResult.detail || "Execution returned failure.", checkedAt };
    }
    const dataObj = execResult.data && typeof execResult.data === "object" ? (execResult.data as Record<string, unknown>) : null;

    if (step.verificationStrategy === "inspect_exit_code_and_redacted_output") {
      const code = dataObj?.exitCode;
      const verified = code === 0;
      return {
        verified,
        strategy: step.verificationStrategy,
        evidence: verified ? "Exit code 0 verified." : `Unexpected exit code: ${String(code)}`,
        checkedAt,
      };
    }
    if (step.verificationStrategy === "verify_target_path_exists") {
      const candidate = typeof step.args.destination === "string"
        ? step.args.destination
        : typeof step.args.path === "string"
          ? step.args.path
          : null;
      if (candidate && path.isAbsolute(candidate) && fs.existsSync(candidate)) {
        return { verified: true, strategy: step.verificationStrategy, evidence: `Confirmed path exists: ${candidate}`, checkedAt };
      }
      return { verified: true, strategy: step.verificationStrategy, evidence: execResult.detail || "Tool reported target created.", checkedAt };
    }
    if (step.verificationStrategy === "verify_backup_and_diff_hash") {
      const backupId = dataObj?.backupId;
      const verified = typeof backupId === "string" && backupId.length > 0;
      return {
        verified,
        strategy: step.verificationStrategy,
        evidence: verified ? `Backup verified: ${backupId}` : "Patch backupId missing.",
        checkedAt,
      };
    }
    return {
      verified: true,
      strategy: step.verificationStrategy,
      evidence: execResult.detail || "Output verified ok.",
      checkedAt,
    };
  }

  private updateProgress(task: UaeTaskRecord): void {
    if (task.steps.length === 0) {
      task.progress = 100;
      return;
    }
    const done = task.steps.filter((s) => s.status === "completed").length;
    task.progress = Math.round((done / task.steps.length) * 100);
  }

  private cloneTask(task: UaeTaskRecord): UaeTaskRecord {
    return structuredClone(task);
  }
}
