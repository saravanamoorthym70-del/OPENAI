import { Router, type Request, type Response } from "express";
import { parseReliabilityVoiceCommand, type ReliabilityEngine } from "./reliabilityEngine.ts";
import type { UniversalActionEngine } from "./universalActionEngine.ts";
import type { AuthedRequest } from "./security.ts";

export interface ReliabilityRouterDeps {
  reliability: ReliabilityEngine;
  uaeEngine: UniversalActionEngine;
  getUserId?: (req: Request) => string;
}

export function createReliabilityRouter(deps: ReliabilityRouterDeps): Router {
  const router = Router();
  const getUserId = (req: Request): string =>
    deps.getUserId ? deps.getUserId(req) : ((req as AuthedRequest).userId || "local-default");

  router.get("/health", (req: Request, res: Response) => {
    const report = deps.reliability.getLatestHealth(getUserId(req));
    return res.json({ ok: true, report });
  });

  router.post("/diagnostics", (req: Request, res: Response) => {
    const report = deps.reliability.runDiagnostics(getUserId(req));
    return res.json({ ok: true, report });
  });

  router.get("/failures", (req: Request, res: Response) => {
    const limit = Number(req.query.limit) || 30;
    const failures = deps.reliability.listFailures(getUserId(req), limit);
    return res.json({ ok: true, failures });
  });

  router.get("/history", (req: Request, res: Response) => {
    const limit = Number(req.query.limit) || 40;
    return res.json({ ok: true, ...deps.reliability.getHistory(getUserId(req), limit) });
  });

  router.get("/audit", (req: Request, res: Response) => {
    const limit = Number(req.query.limit) || 50;
    const entries = deps.reliability.getActionAudit(getUserId(req), limit);
    return res.json({ ok: true, redacted: true, count: entries.length, entries });
  });

  router.get("/tasks/:taskId", (req: Request, res: Response) => {
    const out = deps.reliability.getTaskReliability(String(req.params.taskId || ""), getUserId(req));
    return res.status(out.ok ? 200 : 404).json(out);
  });

  router.post("/recovery/plan", (req: Request, res: Response) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
    const stepId = typeof body.stepId === "string" ? body.stepId.trim() : undefined;
    if (!taskId) return res.status(400).json({ ok: false, error: "taskId is required." });
    const out = deps.reliability.planRecoveryForTask(taskId, getUserId(req), stepId);
    return res.status(out.status).json(out);
  });

  router.post("/recovery/execute", async (req: Request, res: Response) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
    const stepId = typeof body.stepId === "string" ? body.stepId.trim() : undefined;
    if (!taskId) return res.status(400).json({ ok: false, error: "taskId is required." });
    const out = await deps.reliability.executeRecovery(taskId, getUserId(req), stepId);
    return res.status(out.status).json(out);
  });

  router.post("/rollback/:taskId", async (req: Request, res: Response) => {
    const out = await deps.reliability.rollbackWithVerification(String(req.params.taskId || ""), getUserId(req));
    return res.status(out.status).json(out);
  });

  router.get("/export", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    return res.json({ ok: true, report: deps.reliability.exportRedactedReport(getUserId(req)) });
  });

  router.post("/voice", async (req: Request, res: Response) => {
    const userId = getUserId(req);
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const transcript = typeof body.transcript === "string" ? body.transcript.trim() : "";
    if (!transcript) return res.status(400).json({ ok: false, error: "transcript is required." });

    const action = parseReliabilityVoiceCommand(transcript);
    if (!action) {
      return res.json({ ok: false, matched: false, message: "Not a reliability voice command." });
    }

    const ctx = deps.uaeEngine.getContext(userId);
    const failures = deps.reliability.listFailures(userId, 1);
    const targetTaskId = ctx.activeTaskId || failures[0]?.task_id || null;

    if (action.kind === "health") {
      const report = deps.reliability.runDiagnostics(userId);
      return res.json({ ok: true, matched: true, action: "health", report });
    }
    if (action.kind === "diagnose") {
      if (!targetTaskId) return res.json({ ok: true, matched: true, action: "diagnose", message: "No failed tasks found." });
      const planned = deps.reliability.planRecoveryForTask(targetTaskId, userId);
      return res.status(planned.status).json({ ...planned, matched: true, action: "diagnose" });
    }
    if (action.kind === "recover") {
      if (!targetTaskId) return res.json({ ok: false, matched: true, action: "recover", message: "No failed task to recover." });
      const out = await deps.reliability.executeRecovery(targetTaskId, userId);
      return res.status(out.status).json({ ...out, matched: true, action: "recover" });
    }
    if (action.kind === "stop") {
      if (!ctx.activeTaskId) return res.json({ ok: false, matched: true, action: "stop", message: "No active task to stop." });
      const out = deps.uaeEngine.stopTask(ctx.activeTaskId, userId);
      return res.json({ ...out, matched: true, action: "stop" });
    }
    if (action.kind === "rollback") {
      if (!targetTaskId) return res.json({ ok: false, matched: true, action: "rollback", message: "No task available for rollback." });
      const out = await deps.reliability.rollbackWithVerification(targetTaskId, userId);
      return res.status(out.status).json({ ...out, matched: true, action: "rollback" });
    }

    return res.json({ ok: false, matched: false });
  });

  return router;
}
