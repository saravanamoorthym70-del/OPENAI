import { Router, type Request, type Response } from "express";
import type { VoiceIntelligenceBridge } from "./voiceIntelligenceBridge.ts";
import type { DetectedLanguage } from "./intentRouter.ts";
import type { AuthedRequest } from "./security.ts";

export interface VoiceRouterDeps {
  bridge: VoiceIntelligenceBridge;
  getUserId?: (req: Request) => string;
  getProjectId?: (req: Request) => string | undefined;
}

function parseLanguageOpt(raw: unknown): DetectedLanguage | undefined {
  if (raw === "ta-IN" || raw === "ta-Latn" || raw === "en-IN") return raw;
  if (raw === "en-US" || raw === "en-GB") return "en-IN";
  return undefined;
}

export function createVoiceBridgeRouter(deps: VoiceRouterDeps): Router {
  const router = Router();
  const getUserId = (req: Request): string =>
    deps.getUserId ? deps.getUserId(req) : ((req as AuthedRequest).userId || "local-default");

  router.post("/turn", async (req: Request, res: Response) => {
    const userId = getUserId(req);
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const transcript = typeof body.transcript === "string" ? body.transcript : "";
    if (!transcript.trim()) {
      return res.status(400).json({ ok: false, error: "transcript is required." });
    }
    const mode =
      body.interactionMode === "text" ||
      body.interactionMode === "companion" ||
      body.interactionMode === "skydive"
        ? body.interactionMode
        : "voice";
    const ac = new AbortController();
    req.on("close", () => {
      if (!res.writableEnded) ac.abort();
    });

    const pacingMode =
      body.pacingMode === "deliberate" || body.pacingMode === "high_speed" || body.pacingMode === "balanced"
        ? body.pacingMode
        : undefined;

    const out = await deps.bridge.processTurn({
      userId,
      transcript,
      conversationId: typeof body.conversationId === "string" ? body.conversationId : undefined,
      interactionMode: mode,
      pacingMode,
      languageOverride: parseLanguageOpt(body.language),
      projectId: deps.getProjectId?.(req),
      autoStartUae: body.autoStart !== false,
      signal: ac.signal,
    });
    return res.json(out);
  });

  router.get("/context", (req: Request, res: Response) => {
    const userId = getUserId(req);
    const cid = typeof req.query.conversationId === "string" ? req.query.conversationId : undefined;
    const ctx = deps.bridge.getContext(userId, cid);
    if (cid && !ctx) {
      return res.status(404).json({ ok: false, error: "Conversation context not found." });
    }
    return res.json({
      ok: true,
      context: ctx ?? deps.bridge.getOrCreateContext(userId),
    });
  });

  router.post("/interrupt", async (req: Request, res: Response) => {
    const userId = getUserId(req);
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const out = await deps.bridge.interruptActive(userId, {
      conversationId: typeof body.conversationId === "string" ? body.conversationId : undefined,
      stopAll: false,
      reason: typeof body.reason === "string" ? body.reason : "Manual voice interrupt",
    });
    return res.json({ ok: true, ...out });
  });

  router.post("/stop-all", async (req: Request, res: Response) => {
    const userId = getUserId(req);
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const out = await deps.bridge.interruptActive(userId, {
      conversationId: typeof body.conversationId === "string" ? body.conversationId : undefined,
      stopAll: true,
      reason: typeof body.reason === "string" ? body.reason : "Voice emergency stop",
    });
    return res.json({ ok: true, ...out });
  });

  return router;
}
