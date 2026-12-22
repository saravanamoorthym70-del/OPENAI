import { authHeaders, getBase } from './api';
import type { OverlayAnnotation } from './overlayAnnotations';

export interface SkydiveActionTaken {
  tool: string;
  status: 'executed' | 'pending_confirmation' | 'failed' | 'skipped';
  detail: string;
  args?: Record<string, unknown>;
}

export interface SkydivePendingApproval {
  id: string;
  actionHash: string;
  summary: string;
  tool: string;
  riskLevel: string;
}

export interface SkydiveStatusResponse {
  active: boolean;
  status: 'idle' | 'listening' | 'thinking' | 'acting' | 'speaking' | 'awaiting_confirmation';
  active_window: string;
  local_agent_connected?: boolean;
  ydotool_ready?: boolean;
  desktop_session?: string | null;
  pending_confirmation: SkydivePendingApproval | null;
  conversation_id: string;
}

export interface SkydiveCommandResponse {
  ok: boolean;
  reply_text: string;
  actions_taken: SkydiveActionTaken[];
  target_app: string;
  needs_confirmation: boolean;
  pending_approval?: SkydivePendingApproval;
  annotations?: OverlayAnnotation[];
  exit_skydive?: boolean;
  stage?: string;
}

function skydiveFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const base = getBase();
  const headers = authHeaders(
    (init.headers as Record<string, string> | undefined) ?? {},
  );
  return fetch(`${base}${path}`, { ...init, headers });
}

export async function fetchSkydiveStatus(): Promise<SkydiveStatusResponse> {
  const res = await skydiveFetch('/api/skydive/status');
  if (!res.ok) throw new Error(`Skydive status unavailable (${res.status})`);
  return res.json();
}

export async function toggleSkydiveMode(payload: {
  active?: boolean;
  active_window?: string;
}): Promise<{ ok: boolean; active: boolean; status: string; active_window: string; conversation_id: string }> {
  const res = await skydiveFetch('/api/skydive/toggle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Skydive toggle failed (${res.status})`);
  return res.json();
}

export async function sendSkydiveCommand(
  payload: {
    transcript: string;
    active_window?: string;
    include_screen: boolean;
    conversation_id: string;
    confirmed?: boolean;
    pending_action_id?: string;
    action_hash?: string;
  },
  signal?: AbortSignal,
): Promise<SkydiveCommandResponse> {
  const res = await skydiveFetch('/api/skydive/command', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) {
    let detail = '';
    try {
      const data = await res.json();
      detail = data.detail || data.error || '';
    } catch {
      // Fallback to status text below
    }
    throw new Error(detail || `Skydive command failed (${res.status})`);
  }
  return res.json();
}
