import { Router, type Request, type Response } from 'express';
import {
  URDIE_ACTION_VERBS,
  URDIE_PROTOCOL_VERSION,
  UrdieSessionManager,
  auditUrdieEnvironment,
  type UrdieLocalAgentExecutor,
} from './urdieEngine.ts';
import type { AuditLogger } from './security.ts';
import {
  DEFAULT_NORMALIZED_BOUNDS,
  type UaeVisualOverlayPayload,
} from './universalActionEngine.ts';

export interface UrdieRouterDeps {
  getUserId: (req: Request) => string;
  auditLogger?: AuditLogger;
  localAgent?: UrdieLocalAgentExecutor;
  onEmergencyStop?: (userId: string, reason: string) => Promise<void> | void;
  getVisualOverlay?: (userId: string) => UaeVisualOverlayPayload;
}

export function createUrdieRuntime(deps: UrdieRouterDeps) {
  const manager = new UrdieSessionManager({ localAgent: deps.localAgent });
  const router = Router();

  const audit = (req: Request, action: string, status: 'ok' | 'blocked' | 'error', detail: string) => {
    try {
      deps.auditLogger?.record({
        userId: deps.getUserId(req),
        category: 'security',
        action: `urdie_${action}`,
        status,
        detail: detail.slice(0, 260),
        ip: req.ip,
      });
    } catch {
      // Never break API responses on audit write issues
    }
  };

  // Real platform & codec capability audit
  router.get('/environment', (req: Request, res: Response) => {
    const force = req.query.refresh === '1';
    const report = auditUrdieEnvironment(force);
    const userId = deps.getUserId(req);
    const overlay: UaeVisualOverlayPayload = deps.getVisualOverlay
      ? deps.getVisualOverlay(userId)
      : {
          activeWindow: null,
          screenResolution: null,
          normalizedBounds: { ...DEFAULT_NORMALIZED_BOUNDS },
          targetBoxes: [],
          highlightLabels: [],
          pendingConfirmations: [],
        };
    res.json({
      ok: true,
      protocol_version: URDIE_PROTOCOL_VERSION,
      verbs: URDIE_ACTION_VERBS,
      report,
      overlay,
    });
  });

  // Session list / create / inspect
  router.get('/sessions', (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    res.json({ ok: true, sessions: manager.listSessions(userId) });
  });

  router.post('/sessions', (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const session = manager.createSession(userId, {
      cursorMode: body.cursorMode === 'system' ? 'system' : 'virtual',
      mediaConfig: body.mediaConfig && typeof body.mediaConfig === 'object' ? body.mediaConfig : undefined,
      monitors: Array.isArray(body.monitors) ? body.monitors : undefined,
      screenAuthorized: Boolean(body.screenAuthorized),
      micAuthorized: Boolean(body.micAuthorized),
      externalProviderVisionAuthorized: Boolean(body.externalProviderVisionAuthorized),
    });
    audit(req, 'session_create', 'ok', `Created session ${session.sessionId} (${session.cursorMode})`);
    res.status(201).json({ ok: true, session });
  });

  router.get('/sessions/:id', (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const session = manager.getSession(String(req.params.id), userId);
    if (!session) return res.status(404).json({ ok: false, error: 'Session not found.' });
    res.json({ ok: true, session });
  });

  // Consent, monitor selection & cursor mode updates
  router.post('/sessions/:id/consent', (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const updated = manager.updateConsent(String(req.params.id), userId, {
      screenAuthorized: body.screenAuthorized,
      micAuthorized: body.micAuthorized,
      externalProviderVisionAuthorized: body.externalProviderVisionAuthorized,
      cursorMode: body.cursorMode,
      activeMonitorId: body.activeMonitorId,
      monitors: body.monitors,
      sharingSource: body.sharingSource,
      micActive: body.micActive,
      vadSpeaking: body.vadSpeaking,
    });
    if (!updated) return res.status(404).json({ ok: false, error: 'Session not found.' });
    audit(req, 'consent_update', 'ok', `Updated consent on ${updated.sessionId}`);
    res.json({ ok: true, session: updated });
  });

  // WebRTC SDP / ICE / codec negotiation / network stats / reconnect signaling
  router.post('/sessions/:id/signal', (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = manager.handleSignal(String(req.params.id), userId, body);
    if (!result.ok) {
      return res.status(result.error === 'Session not found.' ? 404 : 400).json(result);
    }
    res.json(result);
  });

  // Persistent Server-Sent Events stream for real-time state, virtual cursor, overlays, takeover & approvals
  router.get('/sessions/:id/events', (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const sessionId = String(req.params.id);
    const snapshot = manager.getSession(sessionId, userId);
    if (!snapshot) return res.status(404).json({ ok: false, error: 'Session not found.' });

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    res.write(`event: init\ndata: ${JSON.stringify(snapshot)}\n\n`);

    const unsubscribe = manager.subscribe(sessionId, userId, (ev) => {
      if (!res.writableEnded) {
        res.write(`id: ${ev.eventId}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      }
    });

    const keepAlive = setInterval(() => {
      if (!res.writableEnded) {
        res.write(`: keepalive ${Date.now()}\n\n`);
      }
    }, 15_000);

    req.on('close', () => {
      clearInterval(keepAlive);
      unsubscribe?.();
    });
  });

  // Bounded frame ingestion with SHA-256 deduplication
  router.post('/sessions/:id/frame', (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = manager.ingestFrame(String(req.params.id), userId, body);
    if (!result.ok) {
      return res.status(result.error === 'Session not found.' ? 404 : 403).json(result);
    }
    res.json(result);
  });

  // Virtual cursor & visual canvas overlay updates (strictly isolated from OS input)
  router.post('/sessions/:id/canvas', (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const updated = manager.updateCanvas(String(req.params.id), userId, body);
    if (!updated) return res.status(404).json({ ok: false, error: 'Session not found.' });
    res.json({ ok: true, session: updated });
  });

  // UVIB-integrated voice/text command (EN, Tamil, Tanglish)
  router.post('/sessions/:id/command', async (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const text = typeof body.command === 'string' ? body.command : typeof body.text === 'string' ? body.text : '';
    if (!text.trim()) {
      return res.status(400).json({ ok: false, error: 'command is required.' });
    }
    const out = await manager.proposeFromCommand(String(req.params.id), userId, text);
    if (!out) return res.status(404).json({ ok: false, error: 'Session not found.' });
    audit(req, 'command', out.ok ? 'ok' : 'blocked', `${out.language}: ${text.slice(0, 80)}`);
    res.json(out);
  });

  // Structured 17-verb action validation, safety interlock, approval gate & execution
  router.post('/sessions/:id/actions', async (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const sessionId = String(req.params.id);
    if (!manager.getSession(sessionId, userId)) {
      return res.status(404).json({ ok: false, error: 'Session not found.' });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const actionPayload = body.action ?? body;
    const out = await manager.submitAction(sessionId, userId, actionPayload, {
      bypassFreshFrameCheck: Boolean(body.bypassFreshFrameCheck),
    });
    audit(
      req,
      'action',
      out.status === 'blocked' || out.status === 'rejected' ? 'blocked' : 'ok',
      `${out.status}: ${String(out.validation.normalizedAction?.verb || 'invalid')}`,
    );
    const httpCode =
      out.status === 'blocked'
        ? 403
        : out.status === 'rejected'
          ? 400
          : out.status === 'paused_user_takeover'
            ? 409
            : 200;
    res.status(httpCode).json(out);
  });

  // Parameter-bound approval resolution
  router.post('/sessions/:id/approvals/:approvalId', async (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const decision = req.body?.decision === 'approve' ? 'approve' : 'reject';
    const out = await manager.resolveApproval(
      String(req.params.id),
      userId,
      String(req.params.approvalId),
      decision,
    );
    if (!out) return res.status(404).json({ ok: false, error: 'Session not found.' });
    audit(req, 'approval', out.ok ? 'ok' : 'blocked', `${decision} ${req.params.approvalId} -> ${out.status}`);
    res.json(out);
  });

  // User takeover / physical input interruption monitor endpoint
  router.post('/sessions/:id/interrupt', async (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const origin =
      body.origin === 'physical_mouse' ||
      body.origin === 'physical_keyboard' ||
      body.origin === 'emergency_shortcut' ||
      body.origin === 'voice_barge_in'
        ? body.origin
        : 'manual_button';
    const updated = await manager.triggerTakeover(String(req.params.id), userId, {
      reason: typeof body.reason === 'string' && body.reason.trim() ? body.reason : 'User intervened',
      origin,
      originConfidence:
        body.originConfidence === 'hardware' || body.originConfidence === 'heuristic'
          ? body.originConfidence
          : 'manual',
    });
    if (!updated) return res.status(404).json({ ok: false, error: 'Session not found.' });
    audit(req, 'takeover', 'ok', `${origin}: ${updated.takeover.reason}`);
    res.json({ ok: true, session: updated });
  });

  // Independent emergency stop (works regardless of AI provider status)
  router.post('/sessions/:id/stop', async (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
      ? req.body.reason
      : 'Manual emergency stop button';
    const updated = await manager.emergencyStop(String(req.params.id), userId, reason);
    if (!updated) return res.status(404).json({ ok: false, error: 'Session not found.' });
    try {
      await deps.onEmergencyStop?.(userId, reason);
    } catch {
      // Never block local emergency stop
    }
    audit(req, 'emergency_stop', 'ok', reason);
    res.json({ ok: true, session: updated });
  });

  router.post('/sessions/:id/resume', (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const updated = manager.resumeSession(String(req.params.id), userId);
    if (!updated) return res.status(404).json({ ok: false, error: 'Session not found.' });
    audit(req, 'resume', 'ok', `Resumed ${updated.sessionId} (fresh observation required)`);
    res.json({ ok: true, session: updated });
  });

  router.post('/sessions/:id/hangup', (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'User ended session';
    const updated = manager.hangupSession(String(req.params.id), userId, reason);
    if (!updated) return res.status(404).json({ ok: false, error: 'Session not found.' });
    audit(req, 'hangup', 'ok', reason);
    res.json({ ok: true, session: updated });
  });

  router.get('/sessions/:id/benchmarks', (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const session = manager.getSession(String(req.params.id), userId);
    if (!session) return res.status(404).json({ ok: false, error: 'Session not found.' });
    res.json({
      ok: true,
      sessionId: session.sessionId,
      latency: session.latency,
      media: {
        frameCount: session.media.frameCount,
        skippedIdenticalFrames: session.media.skippedIdenticalFrames,
        currentAdaptiveFps: session.media.currentAdaptiveFps,
      },
      webrtc: {
        connectionState: session.webrtc.connectionState,
        negotiatedVideoCodec: session.webrtc.negotiatedVideoCodec,
        negotiatedAudioCodec: session.webrtc.negotiatedAudioCodec,
        rttMs: session.webrtc.rttMs,
        packetLossPct: session.webrtc.packetLossPct,
        bitrateKbps: session.webrtc.bitrateKbps,
      },
    });
  });

  return { router, manager };
}
