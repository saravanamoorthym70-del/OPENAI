import { Router, type Request, type Response } from "express";
import type { ReadinessEngine } from "./readinessEngine.ts";
import type { AuthedRequest } from "./security.ts";

export interface ReadinessRouterDeps {
  readiness: ReadinessEngine;
  getUserId?: (req: Request) => string;
}

export function createReadinessRouter(deps: ReadinessRouterDeps): Router {
  const router = Router();
  const getUserId = (req: Request): string =>
    deps.getUserId ? deps.getUserId(req) : ((req as AuthedRequest).userId || "local-default");

  router.get("/report", async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const report = await deps.readiness.getLatest(getUserId(req));
    return res.json({ ok: true, report });
  });

  router.post("/evaluate", async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const probeProviders = req.body?.probeProviders !== false;
    const report = await deps.readiness.evaluate(getUserId(req), { probeProviders });
    return res.json({ ok: true, report });
  });

  router.post("/providers", async (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const providers = await deps.readiness.runProviderDiagnostics();
    return res.json({ ok: true, providers });
  });

  return router;
}
