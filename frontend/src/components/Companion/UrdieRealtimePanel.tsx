import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  Hand,
  Mic,
  MicOff,
  MonitorUp,
  MousePointer2,
  OctagonX,
  PhoneOff,
  Play,
  Radio,
  ShieldAlert,
  Sparkles,
  Square,
  Wifi,
} from 'lucide-react';
import {
  urdieApi,
  type UrdieCursorMode,
  type UrdieEnvironmentResponse,
  type UrdieSessionSnapshot,
} from '../../lib/urdieApi';

function fmtMs(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return `${val.toFixed(val < 10 ? 1 : 0)}ms`;
}

export function UrdieRealtimePanel() {
  const [env, setEnv] = useState<UrdieEnvironmentResponse | null>(null);
  const [session, setSession] = useState<UrdieSessionSnapshot | null>(null);
  const [commandInput, setCommandInput] = useState('');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [micStreamActive, setMicStreamActive] = useState(false);
  const [screenStreamActive, setScreenStreamActive] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const esRef = useRef<EventSource | null>(null);
  const sampleTimerRef = useRef<number | null>(null);

  useEffect(() => {
    let active = true;
    urdieApi
      .getEnvironment()
      .then((res) => {
        if (active) setEnv(res);
      })
      .catch(() => {
        // Ignore on unauthenticated SSR or offline probe
      });
    return () => {
      active = false;
    };
  }, []);

  const cleanupMedia = useCallback(() => {
    if (sampleTimerRef.current !== null) {
      window.clearInterval(sampleTimerRef.current);
      sampleTimerRef.current = null;
    }
    esRef.current?.close();
    esRef.current = null;
    dcRef.current?.close();
    dcRef.current = null;
    pcRef.current?.close();
    pcRef.current = null;
    screenStreamRef.current?.getTracks().forEach((t) => t.stop());
    screenStreamRef.current = null;
    micStreamRef.current?.getTracks().forEach((t) => t.stop());
    micStreamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setScreenStreamActive(false);
    setMicStreamActive(false);
  }, []);

  useEffect(() => () => cleanupMedia(), [cleanupMedia]);

  const attachEventStream = useCallback((sessionId: string) => {
    esRef.current?.close();
    if (typeof EventSource === 'undefined') return;
    const es = new EventSource(`/v1/realtime/sessions/${sessionId}/events`);
    es.addEventListener('init', (ev) => {
      try {
        setSession(JSON.parse((ev as MessageEvent).data));
      } catch {
        // ignore parse error
      }
    });
    const refresh = () => {
      // Keep local snapshot in sync without flooding requests
    };
    es.addEventListener('session:emergency_stop', (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent).data);
        setStatusMessage(`Emergency stop active: ${parsed.payload?.reason || 'halted'}`);
      } catch {
        setStatusMessage('Emergency stop active.');
      }
    });
    es.addEventListener('takeover:detected', () => {
      setStatusMessage('User takeover detected — actions paused until you resume.');
    });
    es.addEventListener('action:executed', refresh);
    esRef.current = es;
  }, []);

  const handleStartSession = async () => {
    setBusy(true);
    setStatusMessage(null);
    try {
      const { session: created } = await urdieApi.createSession({ cursorMode: 'virtual' });
      setSession(created);
      attachEventStream(created.sessionId);

      // Establish real local WebRTC peer connection + reliable DataChannel signaling
      if (typeof RTCPeerConnection !== 'undefined') {
        const pc = new RTCPeerConnection({ iceServers: created.webrtc.iceServers });
        pcRef.current = pc;
        const dc = pc.createDataChannel('urdie-actions', { ordered: true });
        dcRef.current = dc;
        dc.onopen = () => {
          void urdieApi.sendSignal(created.sessionId, { type: 'data_channel_state', dataChannelState: 'open' }).then((r) => setSession(r.session));
        };
        pc.onicecandidate = (e) => {
          if (e.candidate) {
            void urdieApi.sendSignal(created.sessionId, {
              type: 'ice_candidate',
              candidate: e.candidate.toJSON(),
              from: 'browser',
            });
          }
        };
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await urdieApi.sendSignal(created.sessionId, { type: 'offer', sdp: offer.sdp });
        const offeredCodecs = ['H264', 'VP8', 'VP9'];
        const codecRes = await urdieApi.sendSignal(created.sessionId, {
          type: 'codec_negotiation',
          offeredVideoCodecs: offeredCodecs,
          offeredAudioCodecs: ['opus'],
        });
        setSession(codecRes.session);
      }
      setStatusMessage('Real-time URDIE session started in safe Virtual Preview cursor mode.');
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : 'Could not start real-time session.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleScreenShare = async () => {
    if (!session) return;
    if (screenStreamActive) {
      if (sampleTimerRef.current !== null) {
        window.clearInterval(sampleTimerRef.current);
        sampleTimerRef.current = null;
      }
      screenStreamRef.current?.getTracks().forEach((t) => t.stop());
      screenStreamRef.current = null;
      if (videoRef.current) videoRef.current.srcObject = null;
      setScreenStreamActive(false);
      const updated = await urdieApi.updateConsent(session.sessionId, {
        screenAuthorized: false,
        sharingSource: 'none',
      });
      setSession(updated.session);
      return;
    }

    if (!navigator.mediaDevices?.getDisplayMedia) {
      setStatusMessage('Browser screen sharing API is unavailable in this context.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 12, max: 30 } },
        audio: false,
      });
      screenStreamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }
      stream.getVideoTracks()[0]?.addEventListener('ended', () => {
        setScreenStreamActive(false);
        void urdieApi.updateConsent(session.sessionId, { screenAuthorized: false, sharingSource: 'none' }).then((r) => setSession(r.session));
      });
      const updated = await urdieApi.updateConsent(session.sessionId, {
        screenAuthorized: true,
        sharingSource: 'browser_display_media',
      });
      setSession(updated.session);
      setScreenStreamActive(true);

      // Adaptive sampled-frame metadata heartbeat (hash-deduped on backend)
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 36;
      const ctx = canvas.getContext('2d');
      sampleTimerRef.current = window.setInterval(() => {
        const video = videoRef.current;
        if (!video || !ctx || video.readyState < 2) return;
        const t0 = performance.now();
        ctx.drawImage(video, 0, 0, 64, 36);
        const data = ctx.getImageData(0, 0, 64, 36).data;
        let hash = 2166136261;
        for (let i = 0; i < data.length; i += 16) {
          hash ^= data[i];
          hash = Math.imul(hash, 16777619);
        }
        const captureMs = performance.now() - t0;
        void urdieApi
          .ingestFrame(session.sessionId, {
            frameHash: `f_${(hash >>> 0).toString(16)}`,
            width: video.videoWidth,
            height: video.videoHeight,
            captureMs,
            source: 'browser_display_media',
          })
          .then((r) => setSession(r.session))
          .catch(() => {});
      }, 1500);
      setStatusMessage('Authorized screen share connected. Frames are deduplicated and masked in-app.');
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : 'Screen sharing permission denied.');
    }
  };

  const handleToggleMic = async () => {
    if (!session) return;
    if (micStreamActive) {
      micStreamRef.current?.getTracks().forEach((t) => t.stop());
      micStreamRef.current = null;
      setMicStreamActive(false);
      const updated = await urdieApi.updateConsent(session.sessionId, {
        micAuthorized: false,
        micActive: false,
      });
      setSession(updated.session);
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setStatusMessage('Microphone API is unavailable in this browser context.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      micStreamRef.current = stream;
      setMicStreamActive(true);
      const updated = await urdieApi.updateConsent(session.sessionId, {
        micAuthorized: true,
        micActive: true,
      });
      setSession(updated.session);
      setStatusMessage('Microphone activated with explicit consent (Opus preferred).');
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : 'Microphone permission denied.');
    }
  };

  const handleCursorModeChange = async (mode: UrdieCursorMode) => {
    if (!session) return;
    try {
      const { session: updated } = await urdieApi.updateConsent(session.sessionId, { cursorMode: mode });
      setSession(updated);
      setStatusMessage(
        mode === 'virtual'
          ? 'Virtual Cursor Mode active: previews only, physical OS pointer untouched.'
          : 'System Cursor Mode active: OS mutations require approval and connected Linux agent.',
      );
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : 'Could not change cursor mode.');
    }
  };

  const handleSendCommand = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session || !commandInput.trim()) return;
    setBusy(true);
    try {
      const res = await urdieApi.sendCommand(session.sessionId, commandInput.trim());
      setSession(res.session);
      setStatusMessage(res.reply);
      setCommandInput('');
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : 'Command failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleTakeover = async () => {
    if (!session) return;
    const { session: updated } = await urdieApi.triggerInterrupt(session.sessionId, {
      reason: 'User took control from Voice Command Center',
      origin: 'manual_button',
    });
    setSession(updated);
    setStatusMessage('Takeover active — queued actions cleared. Resume only after a fresh screen frame.');
  };

  const handleEmergencyStop = async () => {
    if (!session) return;
    cleanupMedia();
    const { session: updated } = await urdieApi.emergencyStop(session.sessionId, 'Emergency Stop button pressed');
    setSession(updated);
    setStatusMessage('EMERGENCY STOP executed independently of AI providers.');
  };

  const handleResume = async () => {
    if (!session) return;
    const { session: updated } = await urdieApi.resumeSession(session.sessionId);
    setSession(updated);
    setStatusMessage('Resumed. Fresh screen frame required before OS pointer actions.');
  };

  const handleHangup = async () => {
    if (!session) return;
    cleanupMedia();
    const { session: updated } = await urdieApi.hangupSession(session.sessionId);
    setSession(updated);
    setStatusMessage('Session ended and ephemeral buffers cleared.');
  };

  const handlePreviewClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!session || session.state === 'ended') return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const nx = Math.round(((e.clientX - rect.left) / rect.width) * 1000);
    const ny = Math.round(((e.clientY - rect.top) / rect.height) * 1000);
    void urdieApi
      .updateCanvas(session.sessionId, {
        cursor: { x: nx, y: ny, visible: true, label: `Preview (${nx}, ${ny})` },
        overlays: [
          { id: 'target_pick', kind: 'highlight', x: nx, y: ny, w: 60, h: 40, label: `${nx},${ny}`, color: '#38bdf8' },
        ],
      })
      .then((r) => setSession(r.session))
      .catch(() => {});
  };

  const stateColor =
    session?.state === 'emergency_stopped'
      ? 'text-[#dc2626]'
      : session?.state === 'paused_user_takeover'
        ? 'text-amber-500'
        : session?.state === 'active'
          ? 'text-[var(--color-success)]'
          : 'text-[var(--color-text-secondary)]';

  return (
    <section
      aria-label="URDIE Real-Time Desktop Intelligence Studio"
      className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3.5 space-y-3"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-[var(--color-border)]">
        <div className="flex items-center gap-2 min-w-0">
          <Radio size={16} className="text-[var(--color-accent)] shrink-0" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-[var(--color-text)] truncate">
            URDIE Real-Time Desktop Studio
          </h2>
          <span className={`text-xs font-mono font-semibold uppercase ${stateColor}`}>
            {session ? session.state : 'idle'}
          </span>
          {env && (
            <span className="text-[11px] text-[var(--color-text-secondary)] font-mono">
              {env.report.sessionType} · {env.verbs.length} verbs
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {!session || session.state === 'ended' ? (
            <button
              type="button"
              onClick={() => void handleStartSession()}
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-md bg-[var(--color-accent)] px-2.5 py-1.5 text-xs font-medium text-[var(--color-on-accent)] hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              <Play size={13} aria-hidden="true" />
              Start Live Session
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => void handleToggleScreenShare()}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2 py-1 text-xs text-[var(--color-text)] hover:bg-[var(--color-bg-tertiary)] cursor-pointer"
              >
                <MonitorUp size={13} aria-hidden="true" />
                {screenStreamActive ? 'Stop Share' : 'Share Screen'}
              </button>
              <button
                type="button"
                onClick={() => void handleToggleMic()}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2 py-1 text-xs text-[var(--color-text)] hover:bg-[var(--color-bg-tertiary)] cursor-pointer"
              >
                {micStreamActive ? <Mic size={13} aria-hidden="true" /> : <MicOff size={13} aria-hidden="true" />}
                {micStreamActive ? 'Mic On' : 'Mic Off'}
              </button>
              <select
                aria-label="Cursor control mode"
                value={session.cursorMode}
                onChange={(e) => void handleCursorModeChange(e.target.value as UrdieCursorMode)}
                className="rounded-md border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2 py-1 text-xs text-[var(--color-text)]"
              >
                <option value="virtual">Virtual Cursor (Preview)</option>
                <option value="system">System Cursor (OS)</option>
              </select>
              {session.takeover.active || session.state === 'emergency_stopped' ? (
                <button
                  type="button"
                  onClick={() => void handleResume()}
                  className="inline-flex items-center gap-1 rounded-md bg-[var(--color-success)] px-2 py-1 text-xs font-medium text-white cursor-pointer"
                >
                  <Play size={12} aria-hidden="true" />
                  Resume
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleTakeover()}
                  className="inline-flex items-center gap-1 rounded-md border border-amber-500/60 bg-amber-500/10 px-2 py-1 text-xs font-medium text-amber-600 dark:text-amber-400 cursor-pointer"
                >
                  <Hand size={12} aria-hidden="true" />
                  I Take Control
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleEmergencyStop()}
                className="inline-flex items-center gap-1 rounded-md bg-[#dc2626] px-2 py-1 text-xs font-semibold text-white hover:bg-[#b91c1c] cursor-pointer"
              >
                <OctagonX size={12} aria-hidden="true" />
                E-Stop
              </button>
              <button
                type="button"
                onClick={() => void handleHangup()}
                aria-label="Hang up real-time session"
                className="inline-flex items-center gap-1 rounded-md border border-[var(--color-border)] px-2 py-1 text-xs text-[var(--color-text-secondary)] hover:text-[var(--color-text)] cursor-pointer"
              >
                <PhoneOff size={12} aria-hidden="true" />
                Hangup
              </button>
            </>
          )}
        </div>
      </div>

      {/* Status Banner */}
      {(statusMessage || session?.takeover.active) && (
        <div
          className={`flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs ${
            session?.state === 'emergency_stopped'
              ? 'border-[#dc2626]/50 bg-[#dc2626]/10 text-[#dc2626]'
              : session?.takeover.active
                ? 'border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                : 'border-[var(--color-border)] bg-[var(--color-bg-secondary)] text-[var(--color-text-secondary)]'
          }`}
        >
          {session?.takeover.active ? <ShieldAlert size={14} aria-hidden="true" /> : <Sparkles size={14} aria-hidden="true" />}
          <span className="truncate">{session?.takeover.active ? session.takeover.reason : statusMessage}</span>
        </div>
      )}

      {/* Telemetry Strip */}
      {session && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
          <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2 py-1.5">
            <div className="flex items-center gap-1 text-[var(--color-text-secondary)]">
              <Wifi size={12} aria-hidden="true" /> WebRTC
            </div>
            <div className="font-mono font-semibold text-[var(--color-text)]">
              {session.webrtc.connectionState} · {session.webrtc.negotiatedVideoCodec || '—'}
            </div>
          </div>
          <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2 py-1.5">
            <div className="flex items-center gap-1 text-[var(--color-text-secondary)]">
              <Activity size={12} aria-hidden="true" /> Frames / FPS
            </div>
            <div className="font-mono font-semibold text-[var(--color-text)] tabular-nums">
              {session.media.frameCount} ({session.media.skippedIdenticalFrames} dedup) · {session.media.currentAdaptiveFps}fps
            </div>
          </div>
          <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2 py-1.5">
            <div className="text-[var(--color-text-secondary)]">AI Provider</div>
            <div className="font-mono font-semibold text-[var(--color-text)] truncate">
              {session.provider.activeProvider} (adapter)
            </div>
          </div>
          <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2 py-1.5">
            <div className="text-[var(--color-text-secondary)]">Latency (p50)</div>
            <div className="font-mono font-semibold text-[var(--color-text)] tabular-nums">
              cap {fmtMs(session.latency.capture.p50Ms)} · exec {fmtMs(session.latency.execution.p50Ms)}
            </div>
          </div>
        </div>
      )}

      {/* Interactive Live Preview Canvas + Virtual Cursor & Overlays */}
      {session && (
        <div
          onClick={handlePreviewClick}
          role="application"
          aria-label="Virtual cursor preview surface (0-1000 normalized coordinates)"
          className="relative h-44 rounded-md border border-[var(--color-border)] bg-black/90 overflow-hidden cursor-crosshair select-none"
        >
          <video
            ref={videoRef}
            autoPlay
            muted
            playsInline
            className={screenStreamActive ? 'w-full h-full object-contain' : 'hidden'}
          />
          {!screenStreamActive && (
            <div className="absolute inset-0 flex flex-col items-center justify-center text-center p-4 text-xs text-white/70">
              <span>Click anywhere here to move the virtual preview cursor (0–1000 range)</span>
              <span className="mt-1 text-[11px] text-white/45">
                Virtual overlay preview is strictly isolated from host OS input · Masking: {session.media.overlayExclusionStatus}
              </span>
            </div>
          )}

          {/* Pointer-events-none visual overlays */}
          <div className="pointer-events-none absolute inset-0">
            {session.canvasOverlays.map((ov) => (
              <div
                key={ov.id}
                className="absolute -translate-x-1/2 -translate-y-1/2 rounded border-2 px-1.5 py-0.5 text-[10px] font-mono text-white whitespace-nowrap"
                style={{
                  left: `${ov.x / 10}%`,
                  top: `${ov.y / 10}%`,
                  borderColor: ov.color || '#38bdf8',
                  backgroundColor: 'rgba(0,0,0,0.72)',
                }}
              >
                {ov.label || ov.kind}
              </div>
            ))}
            {session.virtualCursor.visible && (
              <div
                className="absolute -translate-x-1 -translate-y-1 flex items-center gap-1"
                style={{
                  left: `${session.virtualCursor.x / 10}%`,
                  top: `${session.virtualCursor.y / 10}%`,
                }}
              >
                <MousePointer2
                  size={18}
                  className={session.cursorMode === 'virtual' ? 'text-sky-400 drop-shadow' : 'text-amber-400 drop-shadow'}
                />
                {session.virtualCursor.lastActionLabel && (
                  <span className="rounded bg-black/80 px-1.5 py-0.5 text-[10px] text-white whitespace-nowrap">
                    {session.virtualCursor.lastActionLabel}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Pending Approvals */}
      {session && session.pendingApprovals.length > 0 && (
        <div className="space-y-1.5">
          {session.pendingApprovals.map((appr) => (
            <div
              key={appr.approvalId}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs"
            >
              <div className="min-w-0">
                <span className="font-semibold text-[var(--color-text)]">
                  Approve {appr.verb} → {appr.target}
                </span>
                <span className="ml-2 text-[11px] text-[var(--color-text-secondary)]">({appr.riskLevel} risk)</span>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void urdieApi.resolveApproval(session.sessionId, appr.approvalId, 'approve').then((r) => setSession(r.session))}
                  className="rounded bg-[var(--color-success)] px-2 py-0.5 text-[11px] font-medium text-white cursor-pointer"
                >
                  Approve
                </button>
                <button
                  type="button"
                  onClick={() => void urdieApi.resolveApproval(session.sessionId, appr.approvalId, 'reject').then((r) => setSession(r.session))}
                  className="inline-flex items-center gap-1 rounded border border-[var(--color-border)] px-2 py-0.5 text-[11px] text-[var(--color-text)] cursor-pointer"
                >
                  <Square size={10} aria-hidden="true" /> Reject
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Unified Voice/Text Command Bar (EN / Tamil / Tanglish) */}
      {session && session.state !== 'ended' && (
        <form onSubmit={(e) => void handleSendCommand(e)} className="flex gap-2">
          <input
            type="text"
            value={commandInput}
            onChange={(e) => setCommandInput(e.target.value)}
            placeholder='Try: "what is on my screen?", "open terminal", "Stop, I will take control"'
            className="flex-1 rounded-md border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2.5 py-1.5 text-xs text-[var(--color-text)]"
          />
          <button
            type="submit"
            disabled={busy || !commandInput.trim()}
            className="rounded-md bg-[var(--color-accent)] px-3 py-1.5 text-xs font-medium text-[var(--color-on-accent)] disabled:opacity-50 cursor-pointer"
          >
            Dispatch
          </button>
        </form>
      )}

      {/* Execution Timeline */}
      {session && session.timeline.length > 0 && (
        <div className="max-h-32 overflow-y-auto rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2 space-y-1">
          {session.timeline.slice(-8).reverse().map((entry) => (
            <div key={entry.id} className="flex items-start justify-between gap-2 text-[11px]">
              <span className="text-[var(--color-text)] truncate">
                <span className="font-mono text-[var(--color-accent)]">[{entry.type}]</span> {entry.summary}
              </span>
              {entry.simulated && (
                <span className="shrink-0 font-mono text-[10px] text-amber-500">preview</span>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
