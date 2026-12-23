import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { redactSecrets } from "./safety.ts";
import type { PermissionManager } from "./permissionManager.ts";
import type { PersistentMemoryStore } from "./memoryStore.ts";
import type { AuditLogger } from "./security.ts";
import type {
  UaeTaskRecord,
  UaeTaskStep,
  UaeToolActionEvent,
  UniversalActionEngine,
} from "./universalActionEngine.ts";
import type { ProviderDiagnosticResult } from "./readinessEngine.ts";

export type FailureCategory =
  | "NETWORK_ERROR"
  | "PROVIDER_UNAVAILABLE"
  | "AUTHENTICATION_ERROR"
  | "PERMISSION_DENIED"
  | "TOOL_UNAVAILABLE"
  | "INVALID_INPUT"
  | "TIMEOUT"
  | "DESKTOP_STATE_MISMATCH"
  | "ELEMENT_NOT_FOUND"
  | "APPLICATION_NOT_READY"
  | "FILESYSTEM_ERROR"
  | "RESOURCE_EXHAUSTION"
  | "VERIFICATION_FAILED"
  | "UNKNOWN_ERROR";

export const ALL_FAILURE_CATEGORIES: readonly FailureCategory[] = Object.freeze([
  "NETWORK_ERROR",
  "PROVIDER_UNAVAILABLE",
  "AUTHENTICATION_ERROR",
  "PERMISSION_DENIED",
  "TOOL_UNAVAILABLE",
  "INVALID_INPUT",
  "TIMEOUT",
  "DESKTOP_STATE_MISMATCH",
  "ELEMENT_NOT_FOUND",
  "APPLICATION_NOT_READY",
  "FILESYSTEM_ERROR",
  "RESOURCE_EXHAUSTION",
  "VERIFICATION_FAILED",
  "UNKNOWN_ERROR",
]);

export type HealthStatus = "HEALTHY" | "DEGRADED" | "UNAVAILABLE" | "NEEDS_ATTENTION";

export type VerificationStatus = "verified" | "failed" | "unverified";

export type RollbackStatus =
  | "not_needed"
  | "pending"
  | "fully_rolled_back"
  | "partially_rolled_back"
  | "not_reversible"
  | "failed";

export interface FailureDiagnosis {
  category: FailureCategory;
  confidence: "confirmed" | "probable";
  summary: string;
  evidence: string[];
  recommendedAction: string;
  eligibleForAutoRetry: boolean;
}

export interface ReliabilityOperationRecord {
  operation_id: string;
  task_id: string;
  user_id: string;
  step_id: string;
  tool_id: string;
  mutating: boolean;
  status: "completed" | "failed" | "blocked" | "cancelled" | "skipped" | "awaiting_approval" | "running" | "pending";
  start_time: number;
  end_time: number | null;
  error_category: FailureCategory | null;
  error_message: string | null;
  recovery_attempts: number;
  verification_status: VerificationStatus;
  rollback_status: RollbackStatus;
  diagnosis: FailureDiagnosis | null;
}

export interface RecoveryPlan {
  id: string;
  taskId: string;
  stepId: string | null;
  userId: string;
  category: FailureCategory;
  strategy:
    | "provider_failover"
    | "reobserve_and_reground"
    | "wait_and_recheck"
    | "retry_readonly"
    | "diagnose_service"
    | "inspect_filesystem_conflict"
    | "stop_and_clarify"
    | "request_fresh_approval"
    | "not_recoverable";
  canAutoExecute: boolean;
  requiresApproval: boolean;
  boundedTimeoutMs: number;
  maxAttempts: number;
  steps: string[];
  safetyNotes: string[];
  createdAt: number;
}

export interface ComponentHealth {
  component: string;
  status: HealthStatus;
  summary: string;
  checkedAt: number;
  details?: Record<string, string | number | boolean | null>;
}

export interface HealthReport {
  id: string;
  overallStatus: HealthStatus;
  generatedAt: number;
  components: ComponentHealth[];
  queue: {
    activeTasks: number;
    awaitingApproval: number;
    failedTasks: number;
    completedTasks: number;
  };
  resources: {
    memoryUsedPct: number;
    freeMemoryMb: number;
    totalMemoryMb: number;
    diskFreeMb: number | null;
  };
}

export interface ActionAuditEntry extends UaeToolActionEvent {
  id: string;
}

export interface ReliabilityEngineDeps {
  uaeEngine: UniversalActionEngine;
  permissionManager: PermissionManager;
  memoryStore?: PersistentMemoryStore;
  auditLogger?: Pick<AuditLogger, "record">;
  workspaceRoot: string;
  isLocalAgentConnected?: () => boolean;
  getProviderHealth?: () => {
    geminiConfigured: boolean;
    nvidiaConfigured: boolean;
    ollamaReachable: boolean;
    omniRouteReachable?: boolean;
  };
  getDetailedProviderHealth?: () => ProviderDiagnosticResult[] | null;
  getAudioStatus?: () => { available: boolean; detail: string };
  getActiveTerminalJobs?: (userId: string) => number;
  checkYdotoolSocket?: () => { exists: boolean; path: string };
  maxRecoveryAttempts?: number;
  recoveryTimeoutMs?: number;
}

const DEFAULT_YDOTOOL_SOCKET = "/run/openultron-ydotoold/1000.sock";

export function classifyFailure(input: {
  error?: string | null;
  failureClass?: string | null;
  toolId?: string;
  httpStatus?: number | null;
  verificationFailed?: boolean;
  hasEvidence?: boolean;
}): FailureDiagnosis {
  const raw = String(input.error || "").trim();
  const safeMsg = redactSecrets(raw).slice(0, 300);
  const lower = raw.toLowerCase();
  const fc = String(input.failureClass || "").toLowerCase();
  const evidence: string[] = [];
  if (safeMsg) evidence.push(`Error message: ${safeMsg}`);
  if (typeof input.httpStatus === "number") evidence.push(`HTTP status: ${input.httpStatus}`);
  if (input.failureClass) evidence.push(`Engine class: ${input.failureClass}`);

  const make = (
    category: FailureCategory,
    confidence: "confirmed" | "probable",
    summary: string,
    recommendedAction: string,
    eligibleForAutoRetry: boolean,
  ): FailureDiagnosis => ({
    category,
    confidence,
    summary,
    evidence,
    recommendedAction,
    eligibleForAutoRetry,
  });

  if (input.verificationFailed && !raw) {
    return make(
      "VERIFICATION_FAILED",
      "confirmed",
      "Action executed but post-action verification did not confirm the expected state.",
      "Stop dependent steps, inspect current state, and request user clarification.",
      false,
    );
  }
  if (fc === "permission_denied" || input.httpStatus === 403 || /\b(permission denied|hard-blocked|level 3|restricted scope|eacces|eperm|not allowed|forbidden)\b/i.test(lower)) {
    return make(
      "PERMISSION_DENIED",
      input.httpStatus === 403 || fc === "permission_denied" ? "confirmed" : "probable",
      "Operation blocked by permission policy or OS access controls.",
      "Do not retry automatically or escalate privileges. Review scope in System Control.",
      false,
    );
  }
  if (input.httpStatus === 401 || /\b(unauthorized|invalid token|authentication failed|auth required|bad credentials|expired token|session expired)\b/i.test(lower)) {
    return make(
      "AUTHENTICATION_ERROR",
      input.httpStatus === 401 ? "confirmed" : "probable",
      "Authentication credentials or session token were rejected or expired.",
      "Sign in again or re-pair the local Linux agent token.",
      false,
    );
  }
  if (fc === "timeout" || /\b(timed?\s*out|etimedout|deadline exceeded|abort.*timeout)\b/i.test(lower)) {
    return make(
      "TIMEOUT",
      fc === "timeout" || /timed?\s*out/i.test(lower) ? "confirmed" : "probable",
      "Operation exceeded its bounded execution timeout.",
      "Inspect whether the target completed; only retry if the operation is read-only.",
      true,
    );
  }
  if (/\b(provider unavailable|rate limit|429|503|quota exceeded|model overloaded|gemini.*error|nvidia.*error|omniroute.*error|ollama.*unreachable)\b/i.test(lower) || input.httpStatus === 429 || input.httpStatus === 503) {
    return make(
      "PROVIDER_UNAVAILABLE",
      input.httpStatus === 429 || input.httpStatus === 503 ? "confirmed" : "probable",
      "Primary AI provider is unavailable or rate-limited.",
      "Fail over to the next configured AI provider (OmniRoute / Gemini / NVIDIA / Ollama).",
      true,
    );
  }
  if (/\b(enospc|enomem|out of memory|disk full|no space left|resource exhausted|too many open files|emfile|concurrency limit)\b/i.test(lower)) {
    return make(
      "RESOURCE_EXHAUSTION",
      /\b(enospc|enomem|emfile|no space left)\b/i.test(lower) ? "confirmed" : "probable",
      "System disk, memory, or concurrency capacity is exhausted.",
      "Stop non-essential jobs, free disk/memory space, and re-run diagnostics.",
      false,
    );
  }
  if (/\b(enoent|eexist|eisdir|enotdir|file already exists|no such file|directory not empty|conflict|symlink escape|path traversal)\b/i.test(lower)) {
    return make(
      "FILESYSTEM_ERROR",
      /\b(enoent|eexist|eisdir|enotdir|file already exists|no such file)\b/i.test(lower) ? "confirmed" : "probable",
      "Filesystem path missing, conflicting, or outside allowed roots.",
      "Inspect the target directory state before proposing a safe resolution.",
      false,
    );
  }
  if (fc === "agent_disconnected" || /\b(local linux agent.*disconnected|ydotool.*(unavailable|missing|not running)|socket.*not found|unregistered capability|tool.*unavailable|command not found|enoent.*spawn)\b/i.test(lower)) {
    return make(
      "TOOL_UNAVAILABLE",
      fc === "agent_disconnected" ? "confirmed" : "probable",
      "Required local agent, service, socket, or executable is unavailable.",
      "Run host diagnostics for the local agent and ydotool socket without bypassing security.",
      false,
    );
  }
  if (/\b(stale frame|frame.*changed|screen.*changed|state mismatch|hash mismatch|active window.*changed)\b/i.test(lower)) {
    return make(
      "DESKTOP_STATE_MISMATCH",
      /\b(stale frame|hash mismatch)\b/i.test(lower) ? "confirmed" : "probable",
      "Screen or desktop state changed between observation and execution.",
      "Capture a fresh screen frame and re-ground the target before acting.",
      true,
    );
  }
  if (/\b(element not found|target not found|no matching (button|element|control|node)|could not locate|selector not found)\b/i.test(lower)) {
    return make(
      "ELEMENT_NOT_FOUND",
      "probable",
      "Requested UI element could not be located on screen or in the accessibility tree.",
      "Refresh screen capture/OCR/AT-SPI observation and re-identify the target.",
      true,
    );
  }
  if (/\b(not ready|still loading|starting up|window not open|application not ready|waiting for app)\b/i.test(lower)) {
    return make(
      "APPLICATION_NOT_READY",
      "probable",
      "Target application or window has not finished initializing.",
      "Wait within a bounded timeout and recheck window readiness.",
      true,
    );
  }
  if (fc === "validation_error" || input.httpStatus === 400 || /\b(invalid|must be|required|validation failed|malformed|unsupported argument)\b/i.test(lower)) {
    return make(
      "INVALID_INPUT",
      fc === "validation_error" || input.httpStatus === 400 ? "confirmed" : "probable",
      "Tool input failed schema or safety validation.",
      "Correct the command arguments before attempting execution again.",
      false,
    );
  }
  if (input.verificationFailed || /\b(verification failed|exit code [1-9]|backupid missing|did not match expected)\b/i.test(lower)) {
    return make(
      "VERIFICATION_FAILED",
      "confirmed",
      "Result verification did not confirm task completion.",
      "Stop dependent steps, inspect actual tool output, and request clarification if needed.",
      false,
    );
  }
  if (/\b(econnrefused|econnreset|enotfound|fetch failed|network|dns|socket hang up|offline)\b/i.test(lower)) {
    return make(
      "NETWORK_ERROR",
      /\b(econnrefused|econnreset|enotfound|fetch failed)\b/i.test(lower) ? "confirmed" : "probable",
      "Temporary network or local loopback connection failure.",
      "Retry only if the operation is read-only; otherwise verify state first.",
      true,
    );
  }

  return make(
    "UNKNOWN_ERROR",
    "probable",
    safeMsg || "Operation failed without a recognized diagnostic signature.",
    "Inspect full redacted logs and verify system health before trying again.",
    false,
  );
}

export function buildRecoveryPlan(params: {
  taskId: string;
  step: UaeTaskStep | null;
  userId: string;
  diagnosis: FailureDiagnosis;
  maxAttempts: number;
  boundedTimeoutMs: number;
}): RecoveryPlan {
  const { taskId, step, userId, diagnosis, maxAttempts, boundedTimeoutMs } = params;
  const mutating = Boolean(step?.mutating);
  const id = `rec_${crypto.randomBytes(5).toString("hex")}`;
  const safetyNotes = [
    "Permission checks remain strictly enforced.",
    "No automatic retries on non-idempotent mutating operations.",
    "No privilege escalation or arbitrary root commands.",
  ];

  const base = {
    id,
    taskId,
    stepId: step?.id ?? null,
    userId,
    category: diagnosis.category,
    boundedTimeoutMs,
    maxAttempts: Math.max(1, Math.min(3, maxAttempts)),
    safetyNotes,
    createdAt: Date.now(),
  };

  if (diagnosis.category === "PERMISSION_DENIED") {
    return {
      ...base,
      strategy: "request_fresh_approval",
      canAutoExecute: false,
      requiresApproval: true,
      steps: [
        "Verify whether the scope is Level 2 (approval-eligible) or Level 3 (permanently blocked).",
        "If Level 2, request explicit user approval before attempting again.",
        "If Level 3, halt permanently and report why it is blocked.",
      ],
    };
  }
  if (diagnosis.category === "PROVIDER_UNAVAILABLE") {
    return {
      ...base,
      strategy: "provider_failover",
      canAutoExecute: !mutating,
      requiresApproval: mutating,
      steps: [
        "Switch to the next configured healthy AI provider in failover order.",
        "Check provider availability via non-sensitive status probe.",
        "Re-run only if the step is read-only or freshly approved.",
      ],
    };
  }
  if (diagnosis.category === "DESKTOP_STATE_MISMATCH" || diagnosis.category === "ELEMENT_NOT_FOUND") {
    return {
      ...base,
      strategy: "reobserve_and_reground",
      canAutoExecute: !mutating,
      requiresApproval: mutating,
      steps: [
        "Capture a fresh screen frame and accessibility/OCR snapshot.",
        "Re-ground target coordinates against the updated visual state.",
        "Require fresh approval if the step performs a consequential mutation.",
      ],
    };
  }
  if (diagnosis.category === "APPLICATION_NOT_READY") {
    return {
      ...base,
      strategy: "wait_and_recheck",
      canAutoExecute: !mutating,
      requiresApproval: mutating,
      steps: [
        `Wait briefly within bounded timeout (${boundedTimeoutMs}ms).`,
        "Recheck open windows / readiness via local agent.",
        "Proceed only after confirmed readiness.",
      ],
    };
  }
  if (diagnosis.category === "TOOL_UNAVAILABLE") {
    return {
      ...base,
      strategy: "diagnose_service",
      canAutoExecute: false,
      requiresApproval: false,
      steps: [
        "Inspect local Linux agent health endpoint (/v1/health).",
        "Check ydotool service/socket availability without bypassing security.",
        "Report exact missing component and wait for user action.",
      ],
    };
  }
  if (diagnosis.category === "FILESYSTEM_ERROR") {
    return {
      ...base,
      strategy: "inspect_filesystem_conflict",
      canAutoExecute: false,
      requiresApproval: true,
      steps: [
        "Inspect existing files and permissions inside the allowed directory.",
        "Do not overwrite or delete files automatically.",
        "Propose a safe non-conflicting path for explicit user approval.",
      ],
    };
  }
  if ((diagnosis.category === "NETWORK_ERROR" || diagnosis.category === "TIMEOUT") && !mutating) {
    return {
      ...base,
      strategy: "retry_readonly",
      canAutoExecute: true,
      requiresApproval: false,
      steps: [
        "Confirm operation is read-only and idempotent.",
        `Retry within bounded limit (max ${base.maxAttempts} attempt(s), ${boundedTimeoutMs}ms timeout).`,
        "Verify output strictly before marking completed.",
      ],
    };
  }
  if (diagnosis.category === "VERIFICATION_FAILED") {
    return {
      ...base,
      strategy: "stop_and_clarify",
      canAutoExecute: false,
      requiresApproval: false,
      steps: [
        "Halt all dependent steps immediately.",
        "Present actual observed output and ask the user how to proceed.",
      ],
    };
  }

  return {
    ...base,
    strategy: "not_recoverable",
    canAutoExecute: false,
    requiresApproval: false,
    steps: [
      mutating
        ? "Mutating operation failed or completed uncertainly — automatic retry is forbidden."
        : "Automatic recovery is unsafe for this error category.",
      "Inspect diagnostic report and resolve root cause manually.",
    ],
  };
}

export type ReliabilityVoiceAction =
  | { kind: "health" }
  | { kind: "diagnose" }
  | { kind: "recover" }
  | { kind: "stop" }
  | { kind: "rollback" }
  | null;

export function parseReliabilityVoiceCommand(rawText: string): ReliabilityVoiceAction {
  const cleaned = String(rawText || "")
    .trim()
    .replace(/^(?:hey\s+|ok(?:ay)?\s+)?ultron[,\s]+/i, "")
    .replace(/[.?!]+$/, "")
    .trim();
  const lower = cleaned.toLowerCase();
  if (!cleaned) return null;

  if (
    /\b(?:check\s+(?:your\s+)?(?:system\s+)?health|system\s+health|run\s+diagnostics|health\s+check|health\s+status|provider\s+health)\b/i.test(lower) ||
    /சிஸ்டம்\s*ஹெல்த்|உடல்நிலை|ஆரோக்கியம்/.test(cleaned)
  ) {
    return { kind: "health" };
  }
  if (
    /\b(?:why\s+did\s+(?:(?:that|the|this)\s+)?(?:previous\s+|last\s+)?task\s+fail|diagnose\s+(?:the\s+|last\s+)?(?:failure|error|issue|problem)|what\s+went\s+wrong|inspect\s+failure)\b/i.test(lower) ||
    /என்ன\s*பிரச்சனை/.test(cleaned) ||
    /ஏன்\s*fail\s*ஆச்சு/i.test(cleaned)
  ) {
    return { kind: "diagnose" };
  }
  if (
    /\b(?:try\s+recovering|recover\s+from\s+(?:(?:the|a)\s+)?(?:last\s+|previous\s+)?error|self[\s-]?heal|retry\s+(?:the\s+|last\s+)?(?:operation|task))\b/i.test(lower) ||
    /மறுபடியும்\s*try\s*பண்ணு/i.test(cleaned)
  ) {
    return { kind: "recover" };
  }
  if (
    /\b(?:stop\s+(?:the\s+)?(?:current|active)\s+task|stop\s+task|abort\s+task)\b/i.test(lower) ||
    /நடக்கிற\s*வேலையை\s*நிறுத்து|வேலையை\s*நிறுத்து/.test(cleaned)
  ) {
    return { kind: "stop" };
  }
  if (
    /\b(?:undo\s+(?:the\s+)?last\s+reversible\s+change|rollback\s+(?:the\s+)?last\s+(?:task|change)|undo\s+last\s+change)\b/i.test(lower) ||
    /கடைசி\s*மாற்றத்தை\s*(?:ரத்து|மீட்டமை)/.test(cleaned)
  ) {
    return { kind: "rollback" };
  }
  return null;
}

export class ReliabilityEngine {
  private readonly deps: ReliabilityEngineDeps;
  private readonly healthHistory: Array<{ userId: string; report: HealthReport }> = [];
  private readonly rollbackStates = new Map<string, { status: RollbackStatus; detail: string; verifiedAt: number }>();
  private readonly recoveryHistory: Array<{
    id: string;
    userId: string;
    taskId: string;
    stepId: string | null;
    strategy: string;
    outcome: "recovered" | "blocked" | "failed" | "skipped";
    detail: string;
    ts: number;
  }> = [];
  private readonly maxRecoveryAttempts: number;
  private readonly recoveryTimeoutMs: number;
  private readonly actionAuditBuffer: ActionAuditEntry[] = [];
  private readonly maxActionAuditEntries = 200;
  private detailedProviderGetter: (() => ProviderDiagnosticResult[] | null) | undefined;

  constructor(deps: ReliabilityEngineDeps) {
    this.deps = deps;
    this.detailedProviderGetter = deps.getDetailedProviderHealth;
    this.maxRecoveryAttempts = Math.max(1, Math.min(3, deps.maxRecoveryAttempts ?? 2));
    this.recoveryTimeoutMs = Math.max(500, Math.min(60_000, deps.recoveryTimeoutMs ?? 15_000));
  }

  setProviderDiagnosticsGetter(getter: () => ProviderDiagnosticResult[] | null): void {
    this.detailedProviderGetter = getter;
  }

  recordToolAction(event: UaeToolActionEvent): ActionAuditEntry {
    const entry: ActionAuditEntry = {
      id: `aud_${crypto.randomBytes(5).toString("hex")}`,
      userId: event.userId,
      taskId: event.taskId,
      stepId: event.stepId,
      toolId: event.toolId,
      scope: event.scope,
      riskLevel: event.riskLevel,
      outcome: event.outcome,
      durationMs: Math.max(0, Math.round(event.durationMs)),
      detail: redactSecrets(String(event.detail || "")).slice(0, 260),
      ts: event.ts || Date.now(),
    };
    this.actionAuditBuffer.unshift(entry);
    if (this.actionAuditBuffer.length > this.maxActionAuditEntries) {
      this.actionAuditBuffer.length = this.maxActionAuditEntries;
    }
    return entry;
  }

  getActionAudit(userId: string, limit = 50): ActionAuditEntry[] {
    const bounded = Math.max(1, Math.min(this.maxActionAuditEntries, Math.floor(limit || 50)));
    return this.actionAuditBuffer
      .filter((entry) => entry.userId === userId)
      .slice(0, bounded)
      .map((entry) => ({ ...entry }));
  }

  private getDiskFreeMb(): number | null {
    try {
      const stat = fs.statfsSync(this.deps.workspaceRoot);
      const bytes = Number(stat.bavail) * Number(stat.bsize);
      return Number.isFinite(bytes) ? Math.round(bytes / (1024 * 1024)) : null;
    } catch {
      return null;
    }
  }

  runDiagnostics(userId: string): HealthReport {
    const now = Date.now();
    const totalMem = Math.round(os.totalmem() / (1024 * 1024));
    const freeMem = Math.round(os.freemem() / (1024 * 1024));
    const usedPct = totalMem > 0 ? Math.round(((totalMem - freeMem) / totalMem) * 100) : 0;
    const diskFreeMb = this.getDiskFreeMb();

    const agentConnected = this.deps.isLocalAgentConnected?.() ?? false;
    const socketPath = process.env.YDOTOOL_SOCKET || DEFAULT_YDOTOOL_SOCKET;
    const ydotool = this.deps.checkYdotoolSocket
      ? this.deps.checkYdotoolSocket()
      : { exists: fs.existsSync(socketPath), path: socketPath };

    const audio = this.deps.getAudioStatus
      ? this.deps.getAudioStatus()
      : { available: false, detail: "Audio/microphone status unverified (requires Ubuntu host hardware validation)." };
    const tasks = this.deps.uaeEngine.listTasks(userId, 100);
    const activeTasks = tasks.filter((t) => t.status === "queued" || t.status === "running" || t.status === "paused").length;
    const awaitingApproval = tasks.filter((t) => t.status === "awaiting_approval").length;
    const failedTasks = tasks.filter((t) => t.status === "failed").length;
    const completedTasks = tasks.filter((t) => t.status === "completed").length;
    const activeJobs = this.deps.getActiveTerminalJobs ? this.deps.getActiveTerminalJobs(userId) : 0;

    const detailedProviders = this.detailedProviderGetter?.() ?? null;
    const providers = this.deps.getProviderHealth?.() ?? {
      geminiConfigured: false,
      nvidiaConfigured: false,
      ollamaReachable: false,
      omniRouteReachable: false,
    };

    let aiProviderComponent: ComponentHealth;
    if (detailedProviders && detailedProviders.length > 0) {
      const geminiDiag = detailedProviders.find((p) => p.provider === "gemini");
      const nvidiaDiag = detailedProviders.find((p) => p.provider === "nvidia");
      const ollamaDiag = detailedProviders.find((p) => p.provider === "ollama");
      const omniDiag = detailedProviders.find((p) => p.provider === "omniroute");

      const anyAuthenticated = detailedProviders.some(
        (p) => (p.provider === "gemini" || p.provider === "nvidia") && p.state === "authenticated",
      );
      const anyReachableOptional = detailedProviders.some(
        (p) => (p.provider === "ollama" || p.provider === "omniroute") && p.state === "reachable",
      );
      const anyConfigured = detailedProviders.some(
        (p) => (p.provider === "gemini" || p.provider === "nvidia") && p.configured && p.state !== "unavailable",
      );
      const anyDegraded = detailedProviders.some(
        (p) => (p.provider === "gemini" || p.provider === "nvidia") && p.state === "degraded",
      );

      // Strictly distinguish configured vs authenticated/degraded/unavailable
      const providerHealthStatus: HealthStatus = anyAuthenticated
        ? "HEALTHY"
        : anyConfigured || anyReachableOptional || anyDegraded
          ? "DEGRADED"
          : "UNAVAILABLE";

      const providerSummary = anyAuthenticated
        ? "Primary/fallback AI provider verified authenticated and reachable (keys hidden)."
        : anyDegraded
          ? "Configured AI provider is rate-limited or degraded; failover ready if fallback is available."
          : anyConfigured
            ? "AI provider API key configured (keys hidden); live auth/reachability not yet verified."
            : anyReachableOptional
              ? "Optional local AI provider reachable; cloud keys not configured."
              : "No primary or fallback AI providers configured/available.";

      aiProviderComponent = {
        component: "ai_providers",
        status: providerHealthStatus,
        summary: providerSummary,
        checkedAt: now,
        details: {
          geminiState: geminiDiag?.state ?? "not_configured",
          nvidiaState: nvidiaDiag?.state ?? "not_configured",
          ollamaState: ollamaDiag?.state ?? "not_configured",
          omniRouteState: omniDiag?.state ?? "not_configured",
          geminiConfigured: geminiDiag?.configured ?? providers.geminiConfigured,
          nvidiaConfigured: nvidiaDiag?.configured ?? providers.nvidiaConfigured,
          ollamaReachable: ollamaDiag?.reachable ?? providers.ollamaReachable,
          omniRouteReachable: omniDiag?.reachable ?? Boolean(providers.omniRouteReachable),
        },
      };
    } else {
      const anyProvider =
        providers.geminiConfigured ||
        providers.nvidiaConfigured ||
        providers.ollamaReachable ||
        Boolean(providers.omniRouteReachable);
      aiProviderComponent = {
        component: "ai_providers",
        status: anyProvider ? (providers.geminiConfigured || providers.nvidiaConfigured ? "HEALTHY" : "DEGRADED") : "UNAVAILABLE",
        summary: anyProvider
          ? "At least one AI provider is configured/reachable (keys hidden)."
          : "No AI providers configured or reachable.",
        checkedAt: now,
        details: {
          geminiConfigured: providers.geminiConfigured,
          nvidiaConfigured: providers.nvidiaConfigured,
          ollamaReachable: providers.ollamaReachable,
          omniRouteReachable: Boolean(providers.omniRouteReachable),
        },
      };
    }

    const components: ComponentHealth[] = [
      {
        component: "backend",
        status: "HEALTHY",
        summary: "ULTRON Node backend is running and responsive.",
        checkedAt: now,
      },
      {
        component: "local_agent",
        status: agentConnected ? "HEALTHY" : "UNAVAILABLE",
        summary: agentConnected ? "Local Linux agent connected." : "Local Linux agent is disconnected (host validation pending).",
        checkedAt: now,
      },
      {
        component: "ydotool",
        status: ydotool.exists ? "HEALTHY" : "UNAVAILABLE",
        summary: ydotool.exists ? `ydotool socket present at ${ydotool.path}.` : `ydotool socket not found at ${ydotool.path}.`,
        checkedAt: now,
        details: { socketExists: ydotool.exists },
      },
      aiProviderComponent,
      {
        component: "audio_voice",
        status: audio.available ? "HEALTHY" : "NEEDS_ATTENTION",
        summary: audio.detail,
        checkedAt: now,
      },
      {
        component: "memory_service",
        status: this.deps.memoryStore ? "HEALTHY" : "DEGRADED",
        summary: this.deps.memoryStore ? "User-isolated persistent memory store active." : "Memory store not attached.",
        checkedAt: now,
      },
      {
        component: "uae_queue",
        status: failedTasks > 0 ? "NEEDS_ATTENTION" : "HEALTHY",
        summary: `${activeTasks} active, ${awaitingApproval} awaiting approval, ${failedTasks} failed, ${activeJobs} terminal job(s).`,
        checkedAt: now,
        details: { activeTasks, awaitingApproval, failedTasks, completedTasks, activeJobs },
      },
      {
        component: "resources",
        status: usedPct >= 92 || (diskFreeMb !== null && diskFreeMb < 512)
          ? "NEEDS_ATTENTION"
          : usedPct >= 82
            ? "DEGRADED"
            : "HEALTHY",
        summary: `RAM ${usedPct}% used (${freeMem}MB free)${diskFreeMb !== null ? `, disk ${diskFreeMb}MB free` : ""}.`,
        checkedAt: now,
        details: { memoryUsedPct: usedPct, freeMemoryMb: freeMem, totalMemoryMb: totalMem, diskFreeMb },
      },
    ];

    const overallStatus: HealthStatus =
      components.some((c) => c.component === "backend" && c.status === "UNAVAILABLE")
        ? "UNAVAILABLE"
        : components.some((c) => c.status === "UNAVAILABLE")
          ? "DEGRADED"
          : components.some((c) => c.status === "NEEDS_ATTENTION")
            ? "NEEDS_ATTENTION"
            : components.some((c) => c.status === "DEGRADED")
              ? "DEGRADED"
              : "HEALTHY";

    const report: HealthReport = {
      id: `hlth_${crypto.randomBytes(5).toString("hex")}`,
      overallStatus,
      generatedAt: now,
      components,
      queue: { activeTasks, awaitingApproval, failedTasks, completedTasks },
      resources: { memoryUsedPct: usedPct, freeMemoryMb: freeMem, totalMemoryMb: totalMem, diskFreeMb },
    };

    this.healthHistory.unshift({ userId, report });
    if (this.healthHistory.length > 60) this.healthHistory.length = 60;
    return report;
  }

  getLatestHealth(userId: string): HealthReport {
    const entry = this.healthHistory.find((h) => h.userId === userId);
    return entry ? entry.report : this.runDiagnostics(userId);
  }

  private buildOperationRecord(task: UaeTaskRecord, step: UaeTaskStep): ReliabilityOperationRecord {
    const failed = step.status === "failed" || step.status === "blocked";
    const diagnosis = failed
      ? classifyFailure({
          error: step.error,
          failureClass: step.failureClass,
          toolId: step.toolId,
          verificationFailed: step.verification?.verified === false,
        })
      : null;

    const trackedRollback = this.rollbackStates.get(`${task.userId}:${task.taskId}`);
    const rollbackStatus: RollbackStatus = trackedRollback
      ? trackedRollback.status
      : task.checkpoints.some((c) => c.stepId === step.id && c.rollbackKind === "eng_backup")
        ? "pending"
        : step.mutating && !step.reversible
          ? "not_reversible"
          : "not_needed";

    return {
      operation_id: `${task.taskId}:${step.id}`,
      task_id: task.taskId,
      user_id: task.userId,
      step_id: step.id,
      tool_id: step.toolId,
      mutating: step.mutating,
      status: step.status,
      start_time: step.startedAt ?? task.createdAt,
      end_time: step.finishedAt ?? null,
      error_category: diagnosis?.category ?? null,
      error_message: step.error ? redactSecrets(step.error).slice(0, 300) : null,
      recovery_attempts: step.recoveryAttempts.length,
      verification_status: step.verification
        ? step.verification.verified
          ? "verified"
          : "failed"
        : "unverified",
      rollback_status: rollbackStatus,
      diagnosis,
    };
  }

  getTaskReliability(taskId: string, userId: string): {
    ok: boolean;
    taskId: string;
    status?: string;
    rollback?: { status: RollbackStatus; detail: string; verifiedAt?: number };
    operations: ReliabilityOperationRecord[];
    failureCount: number;
  } {
    const task = this.deps.uaeEngine.getTask(taskId, userId);
    if (!task) {
      return { ok: false, taskId, operations: [], failureCount: 0 };
    }
    const operations = task.steps.map((s) => this.buildOperationRecord(task, s));
    const failureCount = operations.filter((o) => o.error_category !== null).length;
    const rb = this.rollbackStates.get(`${userId}:${taskId}`);
    const hasBackup = task.checkpoints.some((c) => c.rollbackKind === "eng_backup");
    const hasNonBackupCreate = task.checkpoints.some((c) => c.rollbackKind !== "eng_backup");
    return {
      ok: true,
      taskId,
      status: task.status,
      rollback: rb ?? {
        status: hasBackup ? "pending" : hasNonBackupCreate ? "not_reversible" : "not_needed",
        detail: hasBackup
          ? "Reversible backup checkpoint(s) available."
          : hasNonBackupCreate
            ? "Manual review needed for created file(s)."
            : "No rollback required.",
      },
      operations,
      failureCount,
    };
  }

  listFailures(userId: string, limit = 30): ReliabilityOperationRecord[] {
    const tasks = this.deps.uaeEngine.listTasks(userId, 50);
    const out: ReliabilityOperationRecord[] = [];
    for (const task of tasks) {
      for (const step of task.steps) {
        if (step.status === "failed" || step.status === "blocked") {
          out.push(this.buildOperationRecord(task, step));
        }
      }
    }
    return out.slice(0, Math.max(1, Math.min(100, limit)));
  }

  getHistory(userId: string, limit = 40) {
    const tasks = this.deps.uaeEngine.listTasks(userId, 30);
    const ops: ReliabilityOperationRecord[] = [];
    for (const t of tasks) {
      for (const s of t.steps) {
        ops.push(this.buildOperationRecord(t, s));
      }
    }
    return {
      operations: ops.slice(0, Math.max(1, Math.min(100, limit))),
      recoveries: this.recoveryHistory.filter((r) => r.userId === userId).slice(0, 40),
      healthReports: this.healthHistory.filter((h) => h.userId === userId).slice(0, 10).map((h) => h.report),
    };
  }

  planRecoveryForTask(taskId: string, userId: string, stepId?: string): { ok: boolean; status: number; plan?: RecoveryPlan; error?: string } {
    const task = this.deps.uaeEngine.getTask(taskId, userId);
    if (!task) return { ok: false, status: 404, error: "Task not found." };
    const step = stepId
      ? task.steps.find((s) => s.id === stepId) ?? null
      : task.steps.find((s) => s.status === "failed" || s.status === "blocked") ?? null;
    if (!step) return { ok: false, status: 404, error: "No failed step found for recovery planning." };

    const diagnosis = classifyFailure({
      error: step.error,
      failureClass: step.failureClass,
      toolId: step.toolId,
      verificationFailed: step.verification?.verified === false,
    });

    const plan = buildRecoveryPlan({
      taskId,
      step,
      userId,
      diagnosis,
      maxAttempts: this.maxRecoveryAttempts,
      boundedTimeoutMs: this.recoveryTimeoutMs,
    });

    // Record failure pattern safely in user-isolated memory (no secrets/screenshots)
    try {
      this.deps.memoryStore?.store({
        userId,
        projectId: task.projectId,
        category: "task_history",
        content: redactSecrets(`Reliability diagnosis [${diagnosis.category}] (${diagnosis.confidence}) for ${step.toolId}: ${plan.strategy}`),
        metadata: { kind: "reliability_diagnosis", category: diagnosis.category, toolId: step.toolId },
      });
    } catch {
      // Non-fatal
    }

    return { ok: true, status: 200, plan };
  }

  async executeRecovery(taskId: string, userId: string, stepId?: string): Promise<{
    ok: boolean;
    status: number;
    outcome: "recovered" | "blocked" | "failed" | "skipped";
    plan?: RecoveryPlan;
    detail: string;
  }> {
    const planned = this.planRecoveryForTask(taskId, userId, stepId);
    if (!planned.ok || !planned.plan) {
      return { ok: false, status: planned.status, outcome: "failed", detail: planned.error || "Recovery plan unavailable." };
    }
    const plan = planned.plan;
    const task = this.deps.uaeEngine.getTask(taskId, userId);
    const step = task?.steps.find((s) => s.id === plan.stepId);

    // Hard safety gates: never retry mutations automatically, never bypass permissions
    if (!plan.canAutoExecute || step?.mutating || plan.requiresApproval) {
      const detail = step?.mutating
        ? "Automatic retry blocked: mutating operations require explicit user review and fresh approval."
        : `Manual action required (${plan.strategy}): ${plan.steps[0]}`;
      this.recoveryHistory.unshift({
        id: plan.id,
        userId,
        taskId,
        stepId: plan.stepId,
        strategy: plan.strategy,
        outcome: "blocked",
        detail,
        ts: Date.now(),
      });
      return { ok: false, status: 409, outcome: "blocked", plan, detail };
    }

    // Re-check current permission policy before any retry (memory never overrides policy)
    if (step) {
      const perm = this.deps.permissionManager.checkPermission({
        userId,
        scope: step.permissionScope,
        action: `rrs_recover:${step.toolId}`,
        detail: `${taskId}/${step.id}`,
      });
      if (!perm.allowed) {
        const detail = `Recovery denied by Permission Manager (${perm.scope}): ${perm.reason}`;
        this.recoveryHistory.unshift({
          id: plan.id,
          userId,
          taskId,
          stepId: plan.stepId,
          strategy: plan.strategy,
          outcome: "blocked",
          detail,
          ts: Date.now(),
        });
        return { ok: false, status: 403, outcome: "blocked", plan, detail };
      }
    }

    // Re-run read-only task via a fresh safe UAE task (preserves audit trail & verification)
    if (!step) {
      return { ok: false, status: 404, outcome: "failed", plan, detail: "Target step missing." };
    }

    const retryCreated = this.deps.uaeEngine.createTask({
      userId,
      projectId: task?.projectId || "global",
      goal: `Recovery retry: ${step.label}`,
      source: "api",
      autoStart: false,
      explicitSteps: [
        {
          id: `${step.id}_retry`,
          toolId: step.toolId,
          label: `Recovery retry: ${step.label}`,
          args: step.args,
        },
      ],
    });
    if (!retryCreated.ok) {
      return { ok: false, status: 400, outcome: "failed", plan, detail: retryCreated.error };
    }

    const executed = await this.deps.uaeEngine.runTask(retryCreated.task.taskId, userId);
    const ok = executed?.status === "completed";
    const detail = ok
      ? `Read-only recovery succeeded and verified via task ${retryCreated.task.taskId}.`
      : `Recovery retry failed (${executed?.status || "unknown"}): ${executed?.errors[0] || "see task details"}.`;

    this.recoveryHistory.unshift({
      id: plan.id,
      userId,
      taskId,
      stepId: plan.stepId,
      strategy: plan.strategy,
      outcome: ok ? "recovered" : "failed",
      detail,
      ts: Date.now(),
    });
    if (ok) {
      try {
        this.deps.memoryStore?.store({
          userId,
          projectId: task?.projectId || "global",
          category: "task_history",
          content: redactSecrets(`Confirmed recovery [${plan.category}] via ${plan.strategy} for ${step.toolId}.`),
          metadata: { kind: "reliability_recovery", toolId: step.toolId },
        });
      } catch {
        // Non-fatal
      }
    }
    this.deps.auditLogger?.record({
      userId,
      category: "desktop",
      action: "rrs_recovery_execute",
      status: ok ? "ok" : "error",
      detail: `${taskId}/${step.id}: ${detail}`,
    });

    return { ok, status: ok ? 200 : 502, outcome: ok ? "recovered" : "failed", plan, detail };
  }

  async rollbackWithVerification(taskId: string, userId: string): Promise<{
    ok: boolean;
    status: number;
    rollbackStatus: RollbackStatus;
    rolledBack: string[];
    errors: string[];
    detail: string;
  }> {
    const task = this.deps.uaeEngine.getTask(taskId, userId);
    if (!task) {
      return { ok: false, status: 404, rollbackStatus: "failed", rolledBack: [], errors: ["Task not found."], detail: "Task not found." };
    }
    if (task.checkpoints.length === 0) {
      const hasMutating = task.steps.some((s) => s.mutating && s.status === "completed");
      const rbStatus: RollbackStatus = hasMutating ? "not_reversible" : "not_needed";
      const detail = hasMutating
        ? "Completed mutating step(s) have no automatic rollback checkpoint."
        : "No mutating checkpoints require rollback.";
      this.rollbackStates.set(`${userId}:${taskId}`, { status: rbStatus, detail, verifiedAt: Date.now() });
      return { ok: !hasMutating, status: hasMutating ? 409 : 200, rollbackStatus: rbStatus, rolledBack: [], errors: [], detail };
    }

    const res = await this.deps.uaeEngine.rollbackTask(taskId, userId);
    let rbStatus: RollbackStatus;
    if (res.rolledBack.length > 0 && res.errors.length === 0) rbStatus = "fully_rolled_back";
    else if (res.rolledBack.length > 0 && res.errors.length > 0) rbStatus = "partially_rolled_back";
    else if (task.checkpoints.every((c) => c.rollbackKind !== "eng_backup")) rbStatus = "not_reversible";
    else rbStatus = "failed";

    const detail =
      rbStatus === "fully_rolled_back"
        ? `Fully rolled back and verified: ${res.rolledBack.join("; ")}`
        : rbStatus === "partially_rolled_back"
          ? `Partially rolled back (${res.rolledBack.length} restored, ${res.errors.length} need manual review).`
          : rbStatus === "not_reversible"
            ? "Checkpoints require manual review; automatic rollback is not available."
            : `Rollback failed: ${res.errors.join("; ")}`;

    this.rollbackStates.set(`${userId}:${taskId}`, { status: rbStatus, detail, verifiedAt: Date.now() });
    return {
      ok: rbStatus === "fully_rolled_back",
      status: rbStatus === "fully_rolled_back" ? 200 : 409,
      rollbackStatus: rbStatus,
      rolledBack: res.rolledBack,
      errors: res.errors,
      detail,
    };
  }

  exportRedactedReport(userId: string) {
    const health = this.runDiagnostics(userId);
    const failures = this.listFailures(userId, 50);
    const history = this.getHistory(userId, 50);
    return {
      exportedAt: Date.now(),
      version: "1.0.0",
      redacted: true,
      note: "Contains no secrets, API keys, environment variables, tokens, or raw screenshots.",
      health,
      failures,
      recoveries: history.recoveries,
    };
  }
}
