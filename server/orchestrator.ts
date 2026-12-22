import crypto from "node:crypto";
import { classifyIntent, type IntentClassification } from "./intentRouter.ts";
import { classifyActionRiskTier, type PolicyRiskTier } from "./safety.ts";
import type { AuditLogger } from "./security.ts";
import { TOOL_SCOPE_MAP, type PermissionManager } from "./permissionManager.ts";

export type AgentDomain =
  | "desktop"
  | "vision"
  | "research"
  | "engineering"
  | "security"
  | "memory"
  | "system"
  | "terminal";

export type OrchestratorStage =
  | "queued"
  | "running"
  | "blocked"
  | "completed"
  | "failed"
  | "cancelled";

export interface OrchestratorEvent {
  type: "agent" | "step" | "status";
  taskId: string;
  agent: AgentDomain | "orchestrator";
  stepId?: string;
  stepIndex?: number;
  totalSteps?: number;
  stage: OrchestratorStage;
  label: string;
  detail?: string;
  riskTier?: PolicyRiskTier;
}

export interface OrchestratorTaskStep {
  id: string;
  agent: AgentDomain;
  label: string;
  tool?: string;
  args?: Record<string, unknown>;
  input?: Record<string, unknown>;
  /** Explicit permission scope override (e.g., Level 3 restricted scope checks). */
  permissionScope?: string;
  /** Explicit override; otherwise computed by Tier-1 classifyActionRiskTier. */
  requiresApproval?: boolean;
  riskTier?: PolicyRiskTier;
  riskCategory?: string;
  riskReason?: string;
}

export interface OrchestratorPlan {
  taskId: string;
  goal: string;
  projectId: string;
  intent: IntentClassification;
  steps: OrchestratorTaskStep[];
}

export interface AgentStepContext {
  taskId: string;
  userId: string;
  projectId: string;
  signal: AbortSignal;
  emit: (event: Omit<OrchestratorEvent, "taskId">) => void;
}

export interface AgentStepResult {
  ok: boolean;
  status: "completed" | "blocked" | "failed" | "cancelled";
  summary: string;
  data?: unknown;
}

export type AgentHandler = (
  step: OrchestratorTaskStep,
  ctx: AgentStepContext,
) => Promise<AgentStepResult>;

export type AgentHandlerMap = Partial<Record<AgentDomain, AgentHandler>>;

export interface OrchestratorRunResult {
  taskId: string;
  status: "completed" | "approval_required" | "failed" | "cancelled";
  activeAgent: AgentDomain | null;
  steps: Array<{
    step: OrchestratorTaskStep;
    result: AgentStepResult;
  }>;
  events: OrchestratorEvent[];
  summary: string;
}

export interface OrchestratorTaskHistoryEntry {
  taskId: string;
  userId: string;
  projectId: string;
  goal: string;
  status: OrchestratorRunResult["status"] | "running";
  startedAt: number;
  finishedAt?: number;
  stepCount: number;
  summary: string;
}

const MUTATING_AGENTS = new Set<AgentDomain>(["desktop", "engineering", "security", "system", "terminal"]);

const READ_ONLY_TOOLS = new Set<string>([
  "get_desktop_status",
  "capture_screen",
  "read_ocr",
  "inspect_accessibility_tree",
  "inspect_accessibility",
  "find_visible_element",
  "list_windows",
  "get_brightness",
  "get_system_stats",
  "get_network_status",
  "list_processes",
  "list_services",
  "get_installed_apps",
  "list_directory",
  "search_files",
  "find_recent_documents",
  "read_file",
  "read_clipboard",
  "security_audit",
  "memory_search",
  "web_research",
  "screen_analyze",
  "git_status",
  "inspect_repo",
]);

function isMutatingStep(step: OrchestratorTaskStep): boolean {
  if (step.tool && READ_ONLY_TOOLS.has(step.tool)) return false;
  if (step.agent === "memory" || step.agent === "research" || step.agent === "vision") {
    return step.input?.mode === "store";
  }
  return MUTATING_AGENTS.has(step.agent);
}

/**
 * Deterministic planner mapping natural-language requests to existing domain modules
 * (Desktop, Vision, Research, Engineering, Security, Memory) without external frameworks.
 */
export function planMultiAgentTask(
  utterance: string,
  options?: { projectId?: string; taskId?: string },
): OrchestratorPlan {
  const goal = String(utterance || "").trim();
  const projectId = String(options?.projectId || "global").trim() || "global";
  const taskId = options?.taskId || `orch_${crypto.randomBytes(5).toString("hex")}`;
  const intent = classifyIntent(goal);
  const steps: OrchestratorTaskStep[] = [];

  const lower = goal.toLowerCase();

  // Explicit memory intent cues (save/remember/recall)
  const isMemoryStore = /\b(remember|save\s+to\s+memory|note\s+that|store\s+this)\b/i.test(lower);
  const isMemoryRecall = /\b(what\s+did\s+i\s+ask\s+you\s+to\s+remember|recall|from\s+my\s+memory|show\s+my\s+memories?)\b/i.test(lower);
  const isSecurityAudit = /\b(security\s+audit|audit\s+permissions|check\s+security|secret\s+scan)\b/i.test(lower);

  if (intent.intent === "mixed_task" && intent.planSteps && intent.planSteps.length > 0) {
    intent.planSteps.forEach((ps, idx) => {
      const agent: AgentDomain =
        ps.kind === "desktop"
          ? "desktop"
          : ps.kind === "screen"
            ? "vision"
            : ps.kind === "research"
              ? "research"
              : ps.kind === "developer"
                ? "engineering"
                : isMemoryStore || isMemoryRecall
                  ? "memory"
                  : "research";

      const tool = ps.desktopCommand?.tool;
      const args = ps.desktopCommand?.args;
      steps.push({
        id: `step_${idx + 1}`,
        agent,
        label: ps.description,
        tool,
        args,
        input: { text: goal },
        requiresApproval: ps.requiresConfirmation,
      });
    });
  } else if (isSecurityAudit) {
    steps.push({
      id: "step_1",
      agent: "security",
      label: "Run security & permission check",
      tool: "security_audit",
      input: { query: goal },
      requiresApproval: false,
    });
  } else if (isMemoryStore || isMemoryRecall) {
    steps.push({
      id: "step_1",
      agent: "memory",
      label: isMemoryStore ? "Store project-scoped memory" : "Search project-scoped memory",
      tool: isMemoryStore ? "memory_store" : "memory_search",
      input: { text: goal, mode: isMemoryStore ? "store" : "search" },
      requiresApproval: false,
    });
  } else if (intent.intent === "desktop_action" && intent.desktopCommand) {
    const toolName = intent.desktopCommand.tool;
    const systemTools = new Set([
      "list_directory",
      "search_files",
      "copy_file",
      "make_directory",
      "list_processes",
      "list_services",
      "get_installed_apps",
    ]);
    const agent: AgentDomain =
      toolName === "run_command" || toolName === "run_terminal_command"
        ? "terminal"
        : systemTools.has(toolName)
          ? "system"
          : "desktop";
    steps.push({
      id: "step_1",
      agent,
      label: intent.desktopCommand.intentSummary,
      tool: toolName,
      args: intent.desktopCommand.args,
      requiresApproval: intent.desktopCommand.requiresConfirmation,
    });
  } else if (intent.intent === "screen_understanding") {
    steps.push({
      id: "step_1",
      agent: "vision",
      label: "Analyze authorized screen frame",
      tool: "screen_analyze",
      input: { prompt: intent.screenPrompt || goal },
      requiresApproval: false,
    });
  } else if (intent.intent === "developer_task") {
    const devTool = intent.developerAction || "inspect_repo";
    steps.push({
      id: "step_1",
      agent: "engineering",
      label: `Engineering action: ${devTool}`,
      tool: devTool,
      input: { action: devTool, request: goal },
      requiresApproval: devTool === "code_edit",
    });
  } else if (intent.intent === "web_research") {
    steps.push({
      id: "step_1",
      agent: "research",
      label: "Run grounded web research",
      tool: "web_research",
      input: { query: intent.researchQuery || goal },
      requiresApproval: false,
    });
  } else {
    // Minimal fallback: check scoped memory context first for continuity.
    steps.push({
      id: "step_1",
      agent: "memory",
      label: "Retrieve scoped project context",
      tool: "memory_search",
      input: { text: goal, mode: "search" },
      requiresApproval: false,
    });
  }

  return {
    taskId,
    goal,
    projectId,
    intent,
    steps,
  };
}

function evaluateStepRisk(step: OrchestratorTaskStep): {
  tier: PolicyRiskTier;
  category: string;
  reason: string;
  requiresApproval: boolean;
} {
  // Explicit read-only internal actions stay auto unless caller explicitly demands approval.
  if (
    step.requiresApproval === false &&
    (step.agent === "memory" ||
      step.agent === "research" ||
      step.agent === "vision" ||
      step.tool === "security_audit" ||
      step.tool === "git_status" ||
      step.tool === "inspect_repo")
  ) {
    return {
      tier: "auto",
      category: "read",
      reason: `Read-only ${step.agent} step.`,
      requiresApproval: false,
    };
  }

  if (step.tool && MUTATING_AGENTS.has(step.agent)) {
    // Map engineering write tool onto Tier-1 risk policy.
    if (step.agent === "engineering") {
      const readOnlyEng =
        step.tool === "git_status" ||
        step.tool === "inspect_repo" ||
        step.tool === "run_lint" ||
        step.tool === "run_build" ||
        step.tool === "run_tests";
      if (readOnlyEng && !step.requiresApproval) {
        return {
          tier: "auto",
          category: "read",
          reason: `Allowlisted engineering inspection/check (${step.tool}).`,
          requiresApproval: false,
        };
      }
      return {
        tier: "approval",
        category: "overwrite",
        reason: `Engineering mutation (${step.tool}) requires explicit diff approval.`,
        requiresApproval: true,
      };
    }

    const policy = classifyActionRiskTier(step.tool, step.args || {});
    return {
      tier: step.requiresApproval || policy.requiresApproval ? "approval" : "auto",
      category: policy.category,
      reason: policy.reason,
      requiresApproval: Boolean(step.requiresApproval) || policy.requiresApproval,
    };
  }

  return {
    tier: step.requiresApproval ? "approval" : "auto",
    category: step.requiresApproval ? "system" : "read",
    reason: step.requiresApproval
      ? `Step "${step.label}" marked for explicit approval.`
      : `Non-mutating ${step.agent} step.`,
    requiresApproval: Boolean(step.requiresApproval),
  };
}

/**
 * Lightweight, deterministic multi-agent coordinator with:
 * - shared AbortSignal cancellation propagation and emergency stop (`cancelAllForUser`)
 * - centralized PermissionManager + Tier-1 risk gate before mutating sub-agent calls
 * - zero auto-retries on mutating/destructive operations; bounded retries on read-only steps
 * - per-step timeouts and in-memory task history
 * - structured `agent`, `step`, and `status` events for HUD visibility
 */
export class MultiAgentOrchestrator {
  private readonly handlers: AgentHandlerMap;
  private readonly auditLogger?: Pick<AuditLogger, "record">;
  private readonly permissionManager?: PermissionManager;
  private readonly defaultStepTimeoutMs: number;
  private readonly maxReadOnlyRetries: number;
  private readonly activeTasks = new Map<string, { userId: string; controller: AbortController }>();
  private readonly history: OrchestratorTaskHistoryEntry[] = [];
  private readonly maxHistory = 100;

  constructor(options: {
    handlers: AgentHandlerMap;
    auditLogger?: Pick<AuditLogger, "record">;
    permissionManager?: PermissionManager;
    defaultStepTimeoutMs?: number;
    maxReadOnlyRetries?: number;
  }) {
    this.handlers = options.handlers;
    this.auditLogger = options.auditLogger;
    this.permissionManager = options.permissionManager;
    this.defaultStepTimeoutMs = Math.max(1000, Math.min(180_000, options.defaultStepTimeoutMs ?? 30_000));
    this.maxReadOnlyRetries = Math.max(0, Math.min(3, options.maxReadOnlyRetries ?? 1));
  }

  cancelTask(taskId: string, userId?: string): boolean {
    const entry = this.activeTasks.get(taskId);
    if (!entry) return false;
    if (userId && entry.userId !== userId) return false;
    entry.controller.abort(new Error("Task cancelled by user."));
    return true;
  }

  cancelAllForUser(userId?: string): number {
    let count = 0;
    for (const entry of this.activeTasks.values()) {
      if (!userId || entry.userId === userId) {
        entry.controller.abort(new Error("Emergency stop triggered."));
        count += 1;
      }
    }
    return count;
  }

  listTasks(userId?: string, limit = 30): OrchestratorTaskHistoryEntry[] {
    const filtered = userId ? this.history.filter((h) => h.userId === userId) : this.history;
    return filtered.slice(0, Math.max(1, Math.min(100, limit))).map((h) => ({ ...h }));
  }

  async execute(params: {
    plan: OrchestratorPlan;
    userId: string;
    signal?: AbortSignal;
    stepTimeoutMs?: number;
    onEvent?: (event: OrchestratorEvent) => void;
    /** Optional synchronous/async approval resolver for `riskTier === "approval"` steps. */
    approveStep?: (step: OrchestratorTaskStep, reason: string) => Promise<boolean>;
  }): Promise<OrchestratorRunResult> {
    const { plan, userId } = params;
    const events: OrchestratorEvent[] = [];
    const results: Array<{ step: OrchestratorTaskStep; result: AgentStepResult }> = [];
    const localController = new AbortController();
    const stepTimeoutMs = Math.max(50, Math.min(180_000, params.stepTimeoutMs ?? this.defaultStepTimeoutMs));

    const historyEntry: OrchestratorTaskHistoryEntry = {
      taskId: plan.taskId,
      userId,
      projectId: plan.projectId,
      goal: plan.goal.slice(0, 200),
      status: "running",
      startedAt: Date.now(),
      stepCount: plan.steps.length,
      summary: "Running...",
    };
    this.history.unshift(historyEntry);
    if (this.history.length > this.maxHistory) {
      this.history.length = this.maxHistory;
    }
    this.activeTasks.set(plan.taskId, { userId, controller: localController });

    const onParentAbort = () => localController.abort(params.signal?.reason);
    if (params.signal) {
      if (params.signal.aborted) {
        localController.abort(params.signal.reason);
      } else {
        params.signal.addEventListener("abort", onParentAbort, { once: true });
      }
    }

    const emit = (ev: Omit<OrchestratorEvent, "taskId">) => {
      const full: OrchestratorEvent = { taskId: plan.taskId, ...ev };
      events.push(full);
      params.onEvent?.(full);
    };

    const logAudit = (
      action: string,
      status: "ok" | "blocked" | "error" | "pending",
      detail: string,
      agent: AgentDomain | "orchestrator",
    ) => {
      try {
        this.auditLogger?.record({
          userId,
          category: agent === "desktop" ? "desktop" : agent === "research" ? "research" : agent === "memory" ? "memory" : agent === "security" ? "security" : "developer",
          action,
          status,
          detail,
        });
      } catch {
        // Non-fatal
      }
    };

    emit({
      type: "status",
      agent: "orchestrator",
      stage: "queued",
      totalSteps: plan.steps.length,
      label: `Queued ${plan.steps.length} step(s)`,
      detail: plan.goal.slice(0, 120),
    });

    try {
      for (let i = 0; i < plan.steps.length; i++) {
        const rawStep = plan.steps[i];
        const risk = evaluateStepRisk(rawStep);
        const step: OrchestratorTaskStep = {
          ...rawStep,
          riskTier: risk.tier,
          riskCategory: risk.category,
          riskReason: risk.reason,
          requiresApproval: risk.requiresApproval,
        };

        if (localController.signal.aborted) {
          const cancelled: AgentStepResult = {
            ok: false,
            status: "cancelled",
            summary: "Cancelled by shared abort signal before step execution.",
          };
          results.push({ step, result: cancelled });
          emit({
            type: "step",
            agent: step.agent,
            stepId: step.id,
            stepIndex: i,
            totalSteps: plan.steps.length,
            stage: "cancelled",
            label: `Cancelled: ${step.label}`,
            riskTier: risk.tier,
          });
          return {
            taskId: plan.taskId,
            status: "cancelled",
            activeAgent: step.agent,
            steps: results,
            events,
            summary: `Task cancelled at step ${i + 1} (${step.agent}).`,
          };
        }

        emit({
          type: "agent",
          agent: step.agent,
          stepId: step.id,
          stepIndex: i,
          totalSteps: plan.steps.length,
          stage: "running",
          label: `Active agent: ${step.agent}`,
          detail: step.label,
          riskTier: risk.tier,
        });

        // Centralized PermissionManager gate (hard-blocks Level 3; checks Level 2 grants/approvals)
        let permRequiresApproval = false;
        let permReason = "";
        if (this.permissionManager && (step.permissionScope || step.tool)) {
          const scope = step.permissionScope || (step.tool ? TOOL_SCOPE_MAP[step.tool] : undefined);
          if (scope) {
            const permCheck = this.permissionManager.checkPermission({
              userId,
              scope,
              action: step.tool || scope,
              detail: step.label,
            });
            if (permCheck.decision === "deny") {
              const denied: AgentStepResult = {
                ok: false,
                status: "blocked",
                summary: `Blocked by Permission Manager (${permCheck.scope}): ${permCheck.reason}`,
              };
              results.push({ step, result: denied });
              historyEntry.status = "approval_required";
              historyEntry.finishedAt = Date.now();
              historyEntry.summary = denied.summary;
              logAudit("orchestrator_step_denied", "blocked", denied.summary, step.agent);
              emit({
                type: "step",
                agent: step.agent,
                stepId: step.id,
                stepIndex: i,
                totalSteps: plan.steps.length,
                stage: "blocked",
                label: `Blocked: ${step.label}`,
                detail: permCheck.reason,
                riskTier: "approval",
              });
              return {
                taskId: plan.taskId,
                status: "approval_required",
                activeAgent: step.agent,
                steps: results,
                events,
                summary: denied.summary,
              };
            }
            if (permCheck.decision === "require_approval") {
              permRequiresApproval = true;
              permReason = permCheck.reason;
            }
          }
        }

        // Tier-1 risk gate + PermissionManager L2 check before executing any mutating sub-agent action.
        const effectiveRequiresApproval = risk.requiresApproval || permRequiresApproval;
        const effectiveReason = permRequiresApproval ? permReason : risk.reason;
        if (effectiveRequiresApproval) {
          let approved = false;
          if (params.approveStep) {
            approved = await params.approveStep(step, effectiveReason);
          }
          if (!approved) {
            const blocked: AgentStepResult = {
              ok: false,
              status: "blocked",
              summary: `Approval required (${risk.category}): ${effectiveReason}`,
            };
            results.push({ step, result: blocked });
            historyEntry.status = "approval_required";
            historyEntry.finishedAt = Date.now();
            historyEntry.summary = blocked.summary;
            logAudit(
              "orchestrator_step_blocked",
              "pending",
              `${step.agent}/${step.tool || step.id}: ${effectiveReason}`,
              step.agent,
            );
            emit({
              type: "step",
              agent: step.agent,
              stepId: step.id,
              stepIndex: i,
              totalSteps: plan.steps.length,
              stage: "blocked",
              label: `Approval required for ${step.agent}`,
              detail: effectiveReason,
              riskTier: "approval",
            });
            return {
              taskId: plan.taskId,
              status: "approval_required",
              activeAgent: step.agent,
              steps: results,
              events,
              summary: blocked.summary,
            };
          }
        }

        const handler = this.handlers[step.agent];
        if (!handler) {
          const missing: AgentStepResult = {
            ok: false,
            status: "failed",
            summary: `No handler registered for sub-agent "${step.agent}".`,
          };
          results.push({ step, result: missing });
          logAudit("orchestrator_missing_handler", "error", missing.summary, step.agent);
          emit({
            type: "step",
            agent: step.agent,
            stepId: step.id,
            stepIndex: i,
            totalSteps: plan.steps.length,
            stage: "failed",
            label: `Agent unavailable: ${step.agent}`,
            detail: missing.summary,
            riskTier: risk.tier,
          });
          return {
            taskId: plan.taskId,
            status: "failed",
            activeAgent: step.agent,
            steps: results,
            events,
            summary: missing.summary,
          };
        }

        emit({
          type: "step",
          agent: step.agent,
          stepId: step.id,
          stepIndex: i,
          totalSteps: plan.steps.length,
          stage: "running",
          label: step.label,
          riskTier: risk.tier,
        });

        const mutating = isMutatingStep(step);
        const maxAttempts = mutating ? 1 : 1 + this.maxReadOnlyRetries;
        let stepResult: AgentStepResult = {
          ok: false,
          status: "failed",
          summary: `Sub-agent "${step.agent}" did not run.`,
        };

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          const stepController = new AbortController();
          const onLocalAbort = () => stepController.abort(localController.signal.reason);
          localController.signal.addEventListener("abort", onLocalAbort, { once: true });
          const timer = setTimeout(() => {
            stepController.abort(new Error(`Step timed out after ${stepTimeoutMs}ms.`));
          }, stepTimeoutMs);

          try {
            stepResult = await handler(step, {
              taskId: plan.taskId,
              userId,
              projectId: plan.projectId,
              signal: stepController.signal,
              emit,
            });
          } catch (err) {
            if (localController.signal.aborted) {
              stepResult = {
                ok: false,
                status: "cancelled",
                summary: "Step aborted by shared cancellation token.",
              };
            } else if (stepController.signal.aborted) {
              stepResult = {
                ok: false,
                status: "failed",
                summary: `Step timed out after ${stepTimeoutMs}ms.`,
              };
            } else {
              stepResult = {
                ok: false,
                status: "failed",
                summary: err instanceof Error ? err.message : `Sub-agent "${step.agent}" failed.`,
              };
            }
          } finally {
            clearTimeout(timer);
            localController.signal.removeEventListener("abort", onLocalAbort);
          }

          if (stepResult.ok || stepResult.status === "cancelled" || stepResult.status === "blocked" || localController.signal.aborted) {
            break;
          }
        }

        if (localController.signal.aborted && stepResult.status !== "cancelled") {
          stepResult = {
            ok: false,
            status: "cancelled",
            summary: "Cancelled during step execution.",
          };
        }

        results.push({ step, result: stepResult });
        logAudit(
          `orchestrator_step_${step.agent}`,
          stepResult.status === "completed" ? "ok" : stepResult.status === "blocked" ? "blocked" : "error",
          `${step.label}: ${stepResult.summary}`,
          step.agent,
        );

        emit({
          type: "step",
          agent: step.agent,
          stepId: step.id,
          stepIndex: i,
          totalSteps: plan.steps.length,
          stage: stepResult.status,
          label: stepResult.summary,
          riskTier: risk.tier,
        });

        if (stepResult.status === "cancelled") {
          historyEntry.status = "cancelled";
          historyEntry.finishedAt = Date.now();
          historyEntry.summary = stepResult.summary;
          return {
            taskId: plan.taskId,
            status: "cancelled",
            activeAgent: step.agent,
            steps: results,
            events,
            summary: stepResult.summary,
          };
        }
        if (stepResult.status === "blocked") {
          historyEntry.status = "approval_required";
          historyEntry.finishedAt = Date.now();
          historyEntry.summary = stepResult.summary;
          return {
            taskId: plan.taskId,
            status: "approval_required",
            activeAgent: step.agent,
            steps: results,
            events,
            summary: stepResult.summary,
          };
        }
        if (!stepResult.ok || stepResult.status === "failed") {
          historyEntry.status = "failed";
          historyEntry.finishedAt = Date.now();
          historyEntry.summary = stepResult.summary;
          return {
            taskId: plan.taskId,
            status: "failed",
            activeAgent: step.agent,
            steps: results,
            events,
            summary: stepResult.summary,
          };
        }
      }

      const finalSummary =
        results.length > 0
          ? results.map((r) => `[${r.step.agent}] ${r.result.summary}`).join(" | ")
          : "No steps required.";

      historyEntry.status = "completed";
      historyEntry.finishedAt = Date.now();
      historyEntry.summary = finalSummary.slice(0, 240);

      emit({
        type: "status",
        agent: "orchestrator",
        stage: "completed",
        totalSteps: plan.steps.length,
        label: `Completed ${results.length} step(s)`,
        detail: finalSummary.slice(0, 200),
      });

      return {
        taskId: plan.taskId,
        status: "completed",
        activeAgent: null,
        steps: results,
        events,
        summary: finalSummary,
      };
    } finally {
      this.activeTasks.delete(plan.taskId);
      params.signal?.removeEventListener("abort", onParentAbort);
    }
  }
}
