export type UrdieCursorMode = 'virtual' | 'system';

export interface UrdieCanvasElement {
  id: string;
  kind: 'highlight' | 'click' | 'drag_path' | 'selection' | 'ocr_box' | 'label' | 'approval' | 'error';
  x: number;
  y: number;
  w?: number;
  h?: number;
  toX?: number;
  toY?: number;
  label?: string;
  color?: string;
  expiresAt?: number;
}

export interface UrdieApprovalRecord {
  approvalId: string;
  actionId: string;
  actionHash: string;
  verb: string;
  target: string;
  riskLevel: 'low' | 'medium' | 'high' | 'critical';
  reasons: string[];
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  createdAt: number;
}

export interface UrdieLatencyStats {
  count: number;
  lastMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  avgMs: number | null;
}

export interface UrdieSessionSnapshot {
  sessionId: string;
  userId: string;
  state:
    | 'idle'
    | 'connecting'
    | 'active'
    | 'reconnecting'
    | 'paused_user_takeover'
    | 'paused_manual'
    | 'emergency_stopped'
    | 'ended';
  cursorMode: UrdieCursorMode;
  activeTaskId: string | null;
  activeTaskTitle: string | null;
  currentAction: { verb: string; target: string; action_id: string } | null;
  consent: {
    screenAuthorized: boolean;
    micAuthorized: boolean;
    externalProviderVisionAuthorized: boolean;
  };
  webrtc: {
    connectionState: 'new' | 'connecting' | 'connected' | 'disconnected' | 'failed' | 'closed';
    dataChannelState: 'closed' | 'open';
    negotiatedVideoCodec: string | null;
    negotiatedAudioCodec: string | null;
    rttMs: number | null;
    packetLossPct: number | null;
    bitrateKbps: number | null;
    reconnectCount: number;
    iceServers: Array<{ urls: string[]; username?: string; credential?: string }>;
  };
  media: {
    activeMonitorId: string;
    sharingSource: 'browser_display_media' | 'linux_portal' | 'none';
    frameCount: number;
    skippedIdenticalFrames: number;
    lastFrameAgeMs: number | null;
    lastFrameFresh: boolean;
    overlayExclusionStatus: string;
    micActive: boolean;
    vadSpeaking: boolean;
    currentAdaptiveFps: number;
  };
  provider: {
    activeProvider: string;
    adapterMode: string;
    nativeWebRtcIngest: boolean;
  };
  virtualCursor: {
    x: number;
    y: number;
    visible: boolean;
    trail: Array<{ x: number; y: number; ts: number }>;
    mode: UrdieCursorMode;
    lastActionLabel: string | null;
  };
  canvasOverlays: UrdieCanvasElement[];
  takeover: {
    active: boolean;
    reason: string | null;
    origin: string | null;
    originConfidence: string | null;
    requiresFreshObservation: boolean;
  };
  pendingApprovals: UrdieApprovalRecord[];
  timeline: Array<{
    id: string;
    ts: number;
    type: string;
    summary: string;
    verb?: string;
    status?: string;
    simulated?: boolean;
  }>;
  latency: {
    sampleCount: number;
    capture: UrdieLatencyStats;
    encode: UrdieLatencyStats;
    transport: UrdieLatencyStats;
    inference: UrdieLatencyStats;
    actionGeneration: UrdieLatencyStats;
    execution: UrdieLatencyStats;
    verification: UrdieLatencyStats;
    note: string;
  };
}

export interface UrdieEnvironmentResponse {
  ok: boolean;
  protocol_version: string;
  verbs: string[];
  report: {
    sessionType: 'wayland' | 'x11' | 'headless';
    capabilities: Record<string, boolean>;
    overlayExclusionNote: string;
    limitations: string[];
    providers: Array<{ id: string; configured: boolean; model: string | null; transportAdapter: string }>;
  };
}

async function reqJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    ...init,
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export const urdieApi = {
  getEnvironment: () => reqJson<UrdieEnvironmentResponse>('/v1/realtime/environment'),

  createSession: (opts?: { cursorMode?: UrdieCursorMode }) =>
    reqJson<{ ok: boolean; session: UrdieSessionSnapshot }>('/v1/realtime/sessions', {
      method: 'POST',
      body: JSON.stringify(opts || {}),
    }),

  updateConsent: (
    sessionId: string,
    patch: {
      screenAuthorized?: boolean;
      micAuthorized?: boolean;
      externalProviderVisionAuthorized?: boolean;
      cursorMode?: UrdieCursorMode;
      sharingSource?: 'browser_display_media' | 'linux_portal' | 'none';
      micActive?: boolean;
      vadSpeaking?: boolean;
    },
  ) =>
    reqJson<{ ok: boolean; session: UrdieSessionSnapshot }>(`/v1/realtime/sessions/${sessionId}/consent`, {
      method: 'POST',
      body: JSON.stringify(patch),
    }),

  sendSignal: (sessionId: string, signal: Record<string, unknown>) =>
    reqJson<{ ok: boolean; session: UrdieSessionSnapshot; negotiatedCodec?: string | null }>(
      `/v1/realtime/sessions/${sessionId}/signal`,
      {
        method: 'POST',
        body: JSON.stringify(signal),
      },
    ),

  ingestFrame: (
    sessionId: string,
    payload: {
      frameHash: string;
      width?: number;
      height?: number;
      captureMs?: number;
      highResStill?: boolean;
      source?: 'browser_display_media' | 'linux_portal';
    },
  ) =>
    reqJson<{ ok: boolean; changed: boolean; skipped: boolean; session: UrdieSessionSnapshot }>(
      `/v1/realtime/sessions/${sessionId}/frame`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  updateCanvas: (
    sessionId: string,
    payload: { cursor?: { x: number; y: number; visible?: boolean; label?: string }; overlays?: UrdieCanvasElement[]; clear?: boolean },
  ) =>
    reqJson<{ ok: boolean; session: UrdieSessionSnapshot }>(`/v1/realtime/sessions/${sessionId}/canvas`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  sendCommand: (sessionId: string, command: string) =>
    reqJson<{ ok: boolean; reply: string; language: string; interrupted?: boolean; session: UrdieSessionSnapshot }>(
      `/v1/realtime/sessions/${sessionId}/command`,
      {
        method: 'POST',
        body: JSON.stringify({ command }),
      },
    ),

  resolveApproval: (sessionId: string, approvalId: string, decision: 'approve' | 'reject') =>
    reqJson<{ ok: boolean; status: string; session: UrdieSessionSnapshot }>(
      `/v1/realtime/sessions/${sessionId}/approvals/${approvalId}`,
      {
        method: 'POST',
        body: JSON.stringify({ decision }),
      },
    ),

  triggerInterrupt: (
    sessionId: string,
    payload: { reason: string; origin: 'physical_mouse' | 'physical_keyboard' | 'emergency_shortcut' | 'voice_barge_in' | 'manual_button' },
  ) =>
    reqJson<{ ok: boolean; session: UrdieSessionSnapshot }>(`/v1/realtime/sessions/${sessionId}/interrupt`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  emergencyStop: (sessionId: string, reason = 'Emergency Stop clicked in URDIE studio') =>
    reqJson<{ ok: boolean; session: UrdieSessionSnapshot }>(`/v1/realtime/sessions/${sessionId}/stop`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  resumeSession: (sessionId: string) =>
    reqJson<{ ok: boolean; session: UrdieSessionSnapshot }>(`/v1/realtime/sessions/${sessionId}/resume`, {
      method: 'POST',
    }),

  hangupSession: (sessionId: string) =>
    reqJson<{ ok: boolean; session: UrdieSessionSnapshot }>(`/v1/realtime/sessions/${sessionId}/hangup`, {
      method: 'POST',
    }),
};
