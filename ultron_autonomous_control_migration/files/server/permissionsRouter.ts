import crypto from "node:crypto";
import { Router, type Request, type Response } from "express";
import {
  canonicalStringify,
  validateToolArguments,
} from "./safety.ts";
import type { PermissionManager } from "./permissionManager.ts";
import type { TerminalExecutor } from "./terminalExecutor.ts";
import {
  SYSTEM_TOOL_NAMES,
  executeSystemTool,
  type SystemToolName,
} from "./systemTools.ts";
import type { AuditLogger, AuthedRequest } from "./security.ts";

export interface PermissionsRouterDeps {
  permissionManager: PermissionManager;
  terminalExecutor: TerminalExecutor;
  auditLogger: AuditLogger;
  allowedRoots: string[];
  getUserId?: (req: Request) => string;
  getUserRole?: (req: Request) => "admin" | "user";
  isLocalAgentConnected?: () => boolean;
}

interface SystemToolApproval {
  id: string;
  userId: string;
  tool: SystemToolName;
  args: Record<string, unknown>;
  scope: string;
  actionHash: string;
  createdAt: number;
  expiresAt: number;
  status: "pending" | "approved" | "rejected" | "consumed" | "expired";
}

export function createPermissionsRouter(deps: PermissionsRouterDeps): {
  permissionsRouter: Router;
  capabilitiesRouter: Router;
  terminalRouter: Router;
  systemToolsRouter: Router;
} {
  const getUserId = (req: Request): string =>
    deps.getUserId ? deps.getUserId(req) : ((req as AuthedRequest).userId || "local-default");
  const getRole = (req: Request): "admin" | "user" =>
    deps.getUserRole ? deps.getUserRole(req) : ((req as AuthedRequest).authUser?.role || "user");
  const isAdmin = (req: Request): boolean => getRole(req) === "admin";

  const systemApprovals = new Map<string, SystemToolApproval>();

  const computeSystemHash = (userId: string, tool: string, args: Record<string, unknown>) =>
    crypto.createHash("sha256").update(canonicalStringify({ userId, tool, args })).digest("hex");

  // --- /v1/permissions ---
  const permissionsRouter = Router();

  permissionsRouter.get("/", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const includeAll = req.query.all === "1" && isAdmin(req);
    const auditLimit = Number(req.query.auditLimit) || 40;
    const inspection = deps.permissionManager.inspect({
      userId,
      isAdmin: isAdmin(req),
      includeAll,
      auditLimit,
    });
    return res.json(inspection);
  });

  permissionsRouter.post("/grant", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const role = getRole(req);
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const scope = typeof body.scope === "string" ? body.scope.trim() : "";
    if (!scope) {
      return res.status(400).json({ ok: false, error: "scope is required." });
    }
    const ttlMs = body.ttlMs === undefined ? undefined : Number(body.ttlMs);
    if (body.ttlMs !== undefined && (typeof body.ttlMs === "boolean" || !Number.isFinite(ttlMs))) {
      return res.status(400).json({ ok: false, error: "ttlMs must be a finite number." });
    }
    const reason = typeof body.reason === "string" ? body.reason : undefined;
    const result = deps.permissionManager.grantScope({
      userId,
      role,
      scope,
      ttlMs,
      reason,
      grantedBy: userId,
    });
    return res.status(result.status).json(result);
  });

  permissionsRouter.post("/revoke", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const scope = typeof body.scope === "string" ? body.scope.trim() : "";
    if (!scope) {
      return res.status(400).json({ ok: false, error: "scope is required." });
    }
    const result = deps.permissionManager.revokeScope({
      userId,
      scope,
      revokedBy: userId,
    });
    return res.json(result);
  });

  permissionsRouter.delete("/grants/:scope", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const scope = String(req.params.scope || "").trim();
    if (!scope) {
      return res.status(400).json({ ok: false, error: "scope parameter is required." });
    }
    const result = deps.permissionManager.revokeScope({
      userId,
      scope,
      revokedBy: userId,
    });
    return res.json(result);
  });

  permissionsRouter.post("/revoke-all", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const allUsers = body.allUsers === true && isAdmin(req);
    const reason = typeof body.reason === "string" ? body.reason : "User triggered revoke-all.";
    const result = deps.permissionManager.revokeAll({
      userId,
      allUsers,
      revokedBy: userId,
      reason,
    });
    const cancelledJobs = body.cancelActiveJobs === false
      ? 0
      : deps.terminalExecutor.cancelAllForUser(allUsers ? undefined : userId);
    return res.json({ ...result, cancelledJobs });
  });

  permissionsRouter.get("/audit", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const includeAll = req.query.all === "1" && isAdmin(req);
    const limit = Number(req.query.limit) || 50;
    const entries = deps.permissionManager.getAuditHistory({
      userId,
      isAdmin: isAdmin(req),
      includeAll,
      limit,
    });
    return res.json({ ok: true, entries });
  });

  permissionsRouter.get("/:scope", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const scope = String(req.params.scope || "").trim();
    const out = deps.permissionManager.inspectScope({
      userId,
      scope,
      isAdmin: isAdmin(req),
    });
    return res.status("status" in out && typeof out.status === "number" ? out.status : 200).json(out);
  });

  permissionsRouter.post("/:scope/grant", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const role = getRole(req);
    const scope = String(req.params.scope || "").trim();
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const ttlMs = body.ttlMs === undefined ? undefined : Number(body.ttlMs);
    if (body.ttlMs !== undefined && (typeof body.ttlMs === "boolean" || !Number.isFinite(ttlMs))) {
      return res.status(400).json({ ok: false, error: "ttlMs must be a finite number." });
    }
    const reason = typeof body.reason === "string" ? body.reason : undefined;
    const result = deps.permissionManager.grantScope({
      userId,
      role,
      scope,
      ttlMs,
      reason,
      grantedBy: userId,
    });
    return res.status(result.status).json(result);
  });

  permissionsRouter.post("/:scope/revoke", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const scope = String(req.params.scope || "").trim();
    const result = deps.permissionManager.revokeScope({
      userId,
      scope,
      revokedBy: userId,
    });
    return res.json(result);
  });

  // --- /v1/capabilities ---
  const capabilitiesRouter = Router();

  capabilitiesRouter.get("/registry", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const registry = deps.permissionManager.buildCapabilityRegistry({
      userId,
      localAgentConnected: deps.isLocalAgentConnected ? deps.isLocalAgentConnected() : false,
    });
    return res.json(registry);
  });

  // --- /v1/terminal ---
  const terminalRouter = Router();

  terminalRouter.post("/execute", async (req: Request, res: Response) => {
    const userId = getUserId(req);
    const role = getRole(req);
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const command = typeof body.command === "string" ? body.command : "";
    const args = body.args;
    const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
    const timeoutMs = typeof body.timeoutMs === "number" ? body.timeoutMs : undefined;
    const approvalId = typeof body.approvalId === "string" ? body.approvalId.trim() : undefined;

    const ac = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) ac.abort();
    });

    const result = await deps.terminalExecutor.execute({
      userId,
      role,
      command,
      args,
      cwd,
      timeoutMs,
      approvalId,
      signal: ac.signal,
    });
    return res.status(result.status).json(result);
  });

  terminalRouter.post("/approvals/:id/decide", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const approvalId = String(req.params.id || "").trim();
    const decision = req.body?.decision === "approve" ? "approve" : req.body?.decision === "reject" ? "reject" : null;
    if (!decision) {
      return res.status(400).json({ ok: false, error: "decision must be 'approve' or 'reject'." });
    }
    const result = deps.terminalExecutor.decideApproval({
      approvalId,
      userId,
      isAdmin: isAdmin(req),
      decision,
    });
    return res.status(result.status).json(result);
  });

  terminalRouter.get("/jobs", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const includeAll = req.query.all === "1" && isAdmin(req);
    const limit = Number(req.query.limit) || 30;
    return res.json({
      ok: true,
      ...deps.terminalExecutor.listJobs({ userId, isAdmin: isAdmin(req), includeAll, limit }),
    });
  });

  terminalRouter.post("/cancel/:jobId", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const jobId = String(req.params.jobId || "").trim();
    const result = deps.terminalExecutor.cancel(jobId, userId, isAdmin(req));
    return res.status(result.status).json(result);
  });

  // --- /v1/system ---
  const systemToolsRouter = Router();

  systemToolsRouter.post("/approvals/:id/decide", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const id = String(req.params.id || "").trim();
    const rec = systemApprovals.get(id);
    if (!rec) return res.status(404).json({ ok: false, error: "Approval request not found." });
    if (rec.userId !== userId && !isAdmin(req)) {
      return res.status(403).json({ ok: false, error: "Cannot decide another user's approval." });
    }
    if (Date.now() > rec.expiresAt) {
      rec.status = "expired";
      return res.status(409).json({ ok: false, error: "Approval request expired." });
    }
    if (rec.status !== "pending") {
      return res.status(409).json({ ok: false, error: `Approval is already ${rec.status}.` });
    }
    const decision = req.body?.decision === "approve" ? "approve" : req.body?.decision === "reject" ? "reject" : null;
    if (!decision) {
      return res.status(400).json({ ok: false, error: "decision must be 'approve' or 'reject'." });
    }
    rec.status = decision === "approve" ? "approved" : "rejected";
    return res.json({ ok: true, approval: { ...rec } });
  });

  systemToolsRouter.post("/tools/:tool", async (req: Request, res: Response) => {
    const userId = getUserId(req);
    const tool = String(req.params.tool || "").trim() as SystemToolName;
    if (!SYSTEM_TOOL_NAMES.includes(tool)) {
      return res.status(404).json({
        ok: false,
        error: `Unknown system tool "${tool}". Allowed: ${SYSTEM_TOOL_NAMES.join(", ")}.`,
      });
    }

    const body = req.body && typeof req.body === "object" ? req.body : {};
    const rawArgs = body.args && typeof body.args === "object" ? body.args : body;
    const validation = validateToolArguments(tool, rawArgs);
    if (!validation.ok) {
      return res.status(400).json({ ok: false, error: validation.error });
    }

    const baseScope = deps.permissionManager.getScopeForTool(tool) || "privileged.action";
    const effectiveScope = tool === "copy_file" && validation.args.overwrite === true
      ? "fs.overwrite"
      : baseScope;

    let explicitApprovalGranted = false;
    const approvalId = typeof body.approvalId === "string" ? body.approvalId.trim() : undefined;
    if (approvalId) {
      const rec = systemApprovals.get(approvalId);
      if (!rec) return res.status(404).json({ ok: false, error: "Approval token not found." });
      if (rec.userId !== userId) {
        return res.status(403).json({ ok: false, error: "Approval token belongs to another user." });
      }
      if (Date.now() > rec.expiresAt) {
        rec.status = "expired";
        return res.status(409).json({ ok: false, error: "Approval token expired." });
      }
      const hash = computeSystemHash(userId, tool, validation.args);
      if (rec.status !== "approved" || rec.actionHash !== hash) {
        return res.status(409).json({ ok: false, error: "Approval token is invalid, unused, or mismatched." });
      }
      rec.status = "consumed";
      explicitApprovalGranted = true;
    }

    const perm = deps.permissionManager.checkPermission({
      userId,
      scope: effectiveScope,
      action: `system_tool:${tool}`,
      detail: `${tool}`,
      explicitApprovalGranted,
    });
    if (!perm.allowed) {
      if (perm.decision === "deny") {
        return res.status(403).json({ ok: false, blocked: true, error: perm.reason, scope: effectiveScope });
      }
      const now = Date.now();
      const rec: SystemToolApproval = {
        id: `sarp_${crypto.randomBytes(6).toString("hex")}`,
        userId,
        tool,
        args: structuredClone(validation.args),
        scope: effectiveScope,
        actionHash: computeSystemHash(userId, tool, validation.args),
        createdAt: now,
        expiresAt: now + 5 * 60 * 1000,
        status: "pending",
      };
      systemApprovals.set(rec.id, rec);
      return res.status(409).json({
        ok: false,
        outcome: "approval_required",
        error: perm.reason,
        approval: rec,
      });
    }

    const output = await executeSystemTool(tool, validation.args, deps.allowedRoots);
    deps.auditLogger.record({
      userId,
      action: `system_${tool}`,
      category: "desktop",
      status: output.ok ? "ok" : "error",
      detail: `${tool} completed (ok=${Boolean(output.ok)}).`,
    });
    return res.status(output.ok ? 200 : 400).json(output);
  });

  return { permissionsRouter, capabilitiesRouter, terminalRouter, systemToolsRouter };
}
