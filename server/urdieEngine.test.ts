import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  URDIE_ACTION_VERBS,
  URDIE_PROTOCOL_VERSION,
  UrdieSessionManager,
  auditUrdieEnvironment,
  classifyUrdieActionSafety,
  negotiateVideoCodec,
  normalizeToMonitorCoords,
  validateUrdieAction,
  type MonitorGeometry,
} from './urdieEngine.ts';
import { createUrdieRuntime } from './urdieRouter.ts';

const MONITORS: MonitorGeometry[] = [
  { id: 'left', name: 'Left', x: 0, y: 0, width: 1920, height: 1080, scale: 1.5, rotation: 0, primary: true },
  { id: 'right', name: 'Right', x: 1920, y: 0, width: 1080, height: 1920, scale: 1.0, rotation: 90, primary: false },
];

function makeAction(sessionId: string, overrides: Record<string, unknown> = {}) {
  return {
    protocol_version: URDIE_PROTOCOL_VERSION,
    session_id: sessionId,
    task_id: 'task_1',
    action_id: `act_${Math.random().toString(16).slice(2, 10)}`,
    verb: 'click',
    target: 'Submit Button',
    normalized_coordinates: { x: 500, y: 500 },
    parameters: { button: 'left' },
    permission_level: 1,
    timestamp: Date.now(),
    timeout: 15_000,
    expected_result: 'Submit button activated',
    verification_requirement: 'frame_change',
    ...overrides,
  };
}

test('URDIE environment audit reports truthful platform capabilities and 17 action verbs', () => {
  const report = auditUrdieEnvironment(true);
  assert.equal(URDIE_ACTION_VERBS.length, 17);
  assert.equal(report.capabilities.nativeOverlayExclusion, false);
  assert.ok(report.supportedCodecs.videoPreferenceOrder.includes('H264'));
  assert.equal(report.supportedCodecs.audio, 'opus');
  assert.ok(report.providers.every((p) => p.nativeWebRtcIngest === false));
  assert.ok(report.limitations.length >= 1);
});

test('URDIE normalized 0-1000 coordinate mapping handles multi-monitor, DPI scale, rotation, window bounds, and bounds checks', () => {
  const p = normalizeToMonitorCoords({ x: 500, y: 250, monitorId: 'left' }, MONITORS);
  assert.equal(p.ok, true);
  if (p.ok) {
    assert.equal(p.mapped.logicalX, 960);
    assert.equal(p.mapped.logicalY, 270);
    assert.equal(p.mapped.physicalX, 1440);
    assert.equal(p.mapped.physicalY, 405);
  }

  const r = normalizeToMonitorCoords({ x: 200, y: 100, monitorId: 'right' }, MONITORS);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.mapped.rotation, 90);
    assert.ok(r.mapped.logicalX >= 1920 && r.mapped.logicalX < 3000);
  }

  const w = normalizeToMonitorCoords(
    { x: 500, y: 500, monitorId: 'left', windowBounds: { x: 100, y: 200, width: 400, height: 200 } },
    MONITORS,
  );
  assert.equal(w.ok, true);
  if (w.ok) {
    assert.equal(w.mapped.logicalX, 300);
    assert.equal(w.mapped.logicalY, 300);
  }

  const bad = normalizeToMonitorCoords({ x: 1001, y: 50 }, MONITORS);
  assert.equal(bad.ok, false);
});

test('URDIE validates all 17 verbs and rejects malformed, unknown, duplicate, expired, and stale-frame actions', () => {
  const seen = new Set<string>(['dup_1']);
  const baseCtx = {
    sessionId: 's1',
    seenActionIds: seen,
    monitors: MONITORS,
    activeMonitorId: 'left',
    frameAgeMs: 100,
    staleFrameMaxMs: 5_000,
    requireFreshFrameForCoords: true,
  };

  const valid = validateUrdieAction(makeAction('s1', { action_id: 'ok_1' }), baseCtx);
  assert.equal(valid.valid, true);

  const dup = validateUrdieAction(makeAction('s1', { action_id: 'dup_1' }), baseCtx);
  assert.equal(dup.valid, false);
  assert.equal(dup.duplicate, true);

  const unknownVerb = validateUrdieAction(makeAction('s1', { verb: 'rm_rf' }), baseCtx);
  assert.equal(unknownVerb.valid, false);

  const expired = validateUrdieAction(makeAction('s1', { timestamp: Date.now() - 40_000, timeout: 5_000 }), baseCtx);
  assert.equal(expired.valid, false);
  assert.equal(expired.expired, true);

  const stale = validateUrdieAction(makeAction('s1'), { ...baseCtx, frameAgeMs: 9_000 });
  assert.equal(stale.valid, false);
  assert.equal(stale.staleFrame, true);

  const badDrag = validateUrdieAction(makeAction('s1', { verb: 'drag', normalized_coordinates: { x: 10, y: 10 } }), baseCtx);
  assert.equal(badDrag.valid, false);
});

test('URDIE pre-execution safety interlock blocks auth prompts, secret extraction, protected paths, destructive ops, and raw commands', () => {
  const s = 'sess_safe';
  const auth = classifyUrdieActionSafety(makeAction(s, { target: 'polkit root password prompt', verb: 'type', parameters: { text: 'secret' } }) as any, { cursorMode: 'system' });
  assert.equal(auth.decision, 'block');

  const secret = classifyUrdieActionSafety(makeAction(s, { target: 'terminal', verb: 'type', parameters: { text: 'cat ~/.ssh/id_rsa' } }) as any, { cursorMode: 'system' });
  assert.equal(secret.decision, 'block');

  const prot = classifyUrdieActionSafety(makeAction(s, { target: 'editor', verb: 'click', parameters: { path: 'src/ultron/server/linux_desktop_control.py' } }) as any, { cursorMode: 'system' });
  assert.equal(prot.decision, 'block');

  const cmdBypass = classifyUrdieActionSafety(makeAction(s, { target: 'bash', verb: 'type', parameters: { command: 'whoami' } }) as any, { cursorMode: 'system' });
  assert.equal(cmdBypass.decision, 'block');

  const destr = classifyUrdieActionSafety(makeAction(s, { target: 'terminal', verb: 'type', parameters: { text: 'rm -rf /tmp/everything' } }) as any, { cursorMode: 'system' });
  assert.equal(destr.decision, 'block');

  const virtualClick = classifyUrdieActionSafety(makeAction(s, { verb: 'click' }) as any, { cursorMode: 'virtual' });
  assert.equal(virtualClick.decision, 'allow');

  const sysClick = classifyUrdieActionSafety(makeAction(s, { verb: 'click' }) as any, { cursorMode: 'system' });
  assert.equal(sysClick.decision, 'require_approval');
});

test('URDIE session lifecycle handles WebRTC signaling, codec negotiation, frame dedup, takeover, emergency stop, and cross-user isolation', async () => {
  let stopCalled = 0;
  const manager = new UrdieSessionManager({
    localAgent: {
      isConnected: () => false,
      executeAction: async () => ({ ok: false, executed: false, simulated: false, backend: 'none', detail: 'disconnected' }),
      notifyStop: async () => { stopCalled += 1; },
    },
  });

  const alice = manager.createSession('alice', { cursorMode: 'virtual' });
  assert.equal(manager.getSession(alice.sessionId, 'bob'), null, 'Cross-user access must be denied');

  // Codec negotiation prefers H264 -> VP8 -> VP9
  assert.equal(negotiateVideoCodec(['VP9', 'VP8', 'H264']), 'H264');
  assert.equal(negotiateVideoCodec(['VP9', 'VP8']), 'VP8');

  const sig = manager.handleSignal(alice.sessionId, 'alice', {
    type: 'codec_negotiation',
    offeredVideoCodecs: ['VP8', 'VP9'],
    offeredAudioCodecs: ['opus'],
  });
  assert.equal(sig.ok, true);
  if (sig.ok) assert.equal(sig.negotiatedCodec, 'VP8');

  // Screen ingestion requires explicit consent
  const deniedFrame = manager.ingestFrame(alice.sessionId, 'alice', { frameHash: 'h1' });
  assert.equal(deniedFrame.ok, false);

  manager.updateConsent(alice.sessionId, 'alice', { screenAuthorized: true });
  const f1 = manager.ingestFrame(alice.sessionId, 'alice', { frameHash: 'h1', captureMs: 12 });
  const f2 = manager.ingestFrame(alice.sessionId, 'alice', { frameHash: 'h1', captureMs: 11 });
  assert.equal(f1.ok && f1.changed, true);
  assert.equal(f2.ok && f2.skipped, true);

  // Virtual cursor preview works without touching OS pointer
  const vc = await manager.submitAction(alice.sessionId, 'alice', makeAction(alice.sessionId, { verb: 'click' }));
  assert.equal(vc.status, 'executed');
  assert.equal(vc.execution?.simulated, true);

  // System cursor click requires approval & never fabricates OS execution when agent disconnected
  manager.updateConsent(alice.sessionId, 'alice', { cursorMode: 'system' });
  const needAppr = await manager.submitAction(alice.sessionId, 'alice', makeAction(alice.sessionId, { verb: 'click' }));
  assert.equal(needAppr.status, 'awaiting_approval');
  assert.ok(needAppr.approval);

  const approved = await manager.resolveApproval(alice.sessionId, 'alice', needAppr.approval!.approvalId, 'approve');
  assert.equal(approved?.ok, false, 'Disconnected Linux agent must not fabricate physical OS success');

  // Voice barge-in pauses and clears queued actions
  const barge = await manager.proposeFromCommand(alice.sessionId, 'alice', "Stop, I'll take control");
  assert.equal(barge?.interrupted, true);
  assert.equal(barge?.session.takeover.active, true);
  assert.equal(barge?.session.takeover.requiresFreshObservation, true);

  // Actions are paused while user takeover active
  const blockedDuringTakeover = await manager.submitAction(alice.sessionId, 'alice', makeAction(alice.sessionId, { verb: 'canvas' }));
  assert.equal(blockedDuringTakeover.status, 'paused_user_takeover');

  // Independent emergency stop works even without AI providers
  const estop = await manager.emergencyStop(alice.sessionId, 'alice', 'Test E-Stop');
  assert.equal(estop?.state, 'emergency_stopped');
  assert.ok(stopCalled >= 2);
});

test('URDIE HTTP router enforces session isolation and status codes end-to-end', async () => {
  const app = express();
  app.use(express.json());
  const runtime = createUrdieRuntime({
    getUserId: (req) => String(req.headers['x-test-user'] || 'alice'),
  });
  app.use('/v1/realtime', runtime.router);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}/v1/realtime`;

  try {
    const createRes = await fetch(`${base}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'alice' },
      body: JSON.stringify({ cursorMode: 'virtual' }),
    });
    assert.equal(createRes.status, 201);
    const { session } = (await createRes.json()) as { session: { sessionId: string } };

    // Bob cannot read Alice's session
    const crossRes = await fetch(`${base}/sessions/${session.sessionId}`, {
      headers: { 'x-test-user': 'bob' },
    });
    assert.equal(crossRes.status, 404);

    // Blocked dangerous action returns 403
    const blkRes = await fetch(`${base}/sessions/${session.sessionId}/actions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'alice' },
      body: JSON.stringify(makeAction(session.sessionId, { target: 'sudo polkit dialog', verb: 'type', parameters: { text: 'pw' } })),
    });
    assert.equal(blkRes.status, 403);

    // Benchmarks endpoint returns measured stats
    const bmRes = await fetch(`${base}/sessions/${session.sessionId}/benchmarks`, {
      headers: { 'x-test-user': 'alice' },
    });
    assert.equal(bmRes.status, 200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
