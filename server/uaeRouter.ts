import { Router, type Request, type Response } from "express";
import type { PermissionLevel } from "./permissionManager.ts";
import type { UniversalToolDomain } from "./universalToolRegistry.ts";
import {
  detectVoiceFollowUp,
  type PlannedStepSeed,
  type UniversalActionEngine,
} from "./universalActionEngine.ts";
import type { AuthedRequest } from "./security.ts";

export interface UaeRouterDeps {
  engine: UniversalActionEngine;
  registry: {
    list: (filter?: { domain?: UniversalToolDomain; level?: PermissionLevel }) => unknown[];
    getSummary: () => unknown;
  };
  getUserId?: (req: Request) => string;
}

export function createUaeRouter(deps: UaeRouterDeps): Router {
  const router = Router();
  const getUserId = (req: Request): string =>
    deps.getUserId ? deps.getUserId(req) : ((req as AuthedRequest).userId || "local-default");

  router.get("/registry", (req: Request, res: Response) => {
    const domain = typeof req.query.domain === "string" && req.query.domain.trim()
      ? (req.query.domain.trim() as UniversalToolDomain)
      : undefined;
    const rawLevel = req.query.level !== undefined ? Number(req.query.level) : undefined;
    const level = rawLevel === 1 || rawLevel === 2 || rawLevel === 3 ? (rawLevel as PermissionLevel) : undefined;
    return res.json({
      ok: true,
      summary: deps.registry.getSummary(),
      tools: deps.registry.list({ domain, level }),
    });
  });

  router.get("/context", (req: Request, res: Response) => {
    const userId = getUserId(req);
    return res.json({
      ok: true,
      context: deps.engine.getContext(userId),
      overlay: deps.engine.getUserOverlay(userId),
    });
  });

  router.get("/pacing", (req: Request, res: Response) => {
    const userId = getUserId(req);
    return res.json({
      ok: true,
      pacingMode: deps.engine.getPacingMode(userId),
      supportedModes: ["deliberate", "balanced", "high_speed"],
    });
  });

  router.post("/pacing", (req: Request, res: Response) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const mode = body.mode ?? body.pacingMode;
    if (mode !== "deliberate" && mode !== "balanced" && mode !== "high_speed") {
      return res.status(400).json({ ok: false, error: "mode must be 'deliberate', 'balanced', or 'high_speed'." });
    }
    const context = deps.engine.setPacingMode(getUserId(req), mode);
    return res.json({ ok: true, pacingMode: context.pacingMode, context });
  });

  router.get("/tasks", (req: Request, res: Response) => {
    const limit = Number(req.query.limit) || 30;
    return res.json({ ok: true, tasks: deps.engine.listTasks(getUserId(req), limit) });
  });

  router.get("/tasks/:taskId", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const taskId = String(req.params.taskId || "");
    const task = deps.engine.getTask(taskId, userId);
    if (!task) return res.status(404).json({ ok: false, error: "Task not found." });
    return res.json({
      ok: true,
      task,
      overlay: deps.engine.getTaskOverlay(taskId, userId),
    });
  });

  router.post("/plan", (req: Request, res: Response) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const goal = typeof body.goal === "string" ? body.goal.trim() : "";
    const explicitSteps = Array.isArray(body.steps) ? (body.steps as PlannedStepSeed[]) : undefined;
    const plan = deps.engine.planTask(goal, { userId: getUserId(req), explicitSteps });
    return res.status(plan.ok ? 200 : 400).json(plan);
  });

  router.post("/tasks", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const goal = typeof body.goal === "string" ? body.goal.trim() : "";
    const projectId = typeof body.projectId === "string" ? body.projectId.trim() : "global";
    const source = body.source === "voice" || body.source === "text" ? body.source : "api";
    const autoStart = body.autoStart !== false;
    const explicitSteps = Array.isArray(body.steps) ? (body.steps as PlannedStepSeed[]) : undefined;
    const pacingMode =
      body.pacingMode === "deliberate" || body.pacingMode === "balanced" || body.pacingMode === "high_speed"
        ? body.pacingMode
        : undefined;
    const created = deps.engine.createTask({ userId, projectId, goal, source, autoStart, explicitSteps, pacingMode });
    if (!created.ok) return res.status(400).json(created);
    return res.status(created.duplicate ? 200 : 201).json(created);
  });

  router.post("/tasks/:taskId/pause", (req: Request, res: Response) => {
    const out = deps.engine.pauseTask(String(req.params.taskId || ""), getUserId(req));
    return res.status(out.ok ? 200 : 400).json(out);
  });

  router.post("/tasks/:taskId/resume", (req: Request, res: Response) => {
    const out = deps.engine.resumeTask(String(req.params.taskId || ""), getUserId(req));
    return res.status(out.ok ? 200 : 400).json(out);
  });

  router.post("/tasks/:taskId/stop", (req: Request, res: Response) => {
    const out = deps.engine.stopTask(String(req.params.taskId || ""), getUserId(req));
    return res.status(out.ok ? 200 : 404).json(out);
  });

  router.post("/tasks/:taskId/approvals/:approvalId/decide", (req: Request, res: Response) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const decision = body.decision === "approve" || body.decision === "reject" ? body.decision : null;
    if (!decision) {
      return res.status(400).json({ ok: false, error: "decision must be 'approve' or 'reject'." });
    }
    const out = deps.engine.decideApproval({
      taskId: String(req.params.taskId || ""),
      approvalId: String(req.params.approvalId || ""),
      userId: getUserId(req),
      decision,
    });
    return res.status(out.status).json(out);
  });

  router.post("/tasks/:taskId/rollback", async (req: Request, res: Response) => {
    const out = await deps.engine.rollbackTask(String(req.params.taskId || ""), getUserId(req));
    return res.status(out.status).json(out);
  });

  router.post("/voice", async (req: Request, res: Response) => {
    const userId = getUserId(req);
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const transcript = typeof body.transcript === "string" ? body.transcript.trim() : "";
    if (!transcript) return res.status(400).json({ ok: false, error: "transcript is required." });

    const followUp = detectVoiceFollowUp(transcript);
    const ctx = deps.engine.getContext(userId);
    if (followUp === "stop_all") {
      const stopped = deps.engine.stopAll(userId);
      return res.json({ ok: true, kind: "follow_up", action: "stop_all", ...stopped });
    }
    if (followUp === "stop" && ctx.activeTaskId) {
      const out = deps.engine.stopTask(ctx.activeTaskId, userId);
      return res.json({ ok: out.ok, kind: "follow_up", action: "stop", task: out.task });
    }
    if (followUp === "continue" && ctx.activeTaskId) {
      const out = deps.engine.resumeTask(ctx.activeTaskId, userId);
      return res.status(out.ok ? 200 : 409).json({ ok: out.ok, kind: "follow_up", action: "continue", error: out.error, task: out.task });
    }
    if (followUp === "undo" && ctx.activeTaskId) {
      const out = await deps.engine.rollbackTask(ctx.activeTaskId, userId);
      return res.status(out.status).json({ ok: out.ok, kind: "follow_up", action: "undo", rolledBack: out.rolledBack, errors: out.errors, task: out.task });
    }
    if (followUp === "clarify_reject") {
      if (ctx.activeTaskId) deps.engine.pauseTask(ctx.activeTaskId, userId);
      return res.json({ ok: true, kind: "follow_up", action: "clarify_reject", message: "Paused current task. Tell me what you meant instead." });
    }

    const created = deps.engine.createTask({
      userId,
      projectId: typeof body.projectId === "string" ? body.projectId : "global",
      goal: transcript,
      source: "voice",
      autoStart: true,
    });
    if (!created.ok) return res.status(400).json(created);
    return res.status(created.duplicate ? 200 : 201).json({
      ok: true,
      kind: created.duplicate ? "duplicate_ignored" : "task_started",
      duplicate: Boolean(created.duplicate),
      task: created.task,
    });
  });

  router.post("/stop-all", (req: Request, res: Response) => {
    const out = deps.engine.stopAll(getUserId(req));
    return res.json({ ok: true, ...out });
  });

  return router;
}
