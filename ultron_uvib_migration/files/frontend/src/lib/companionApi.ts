import { getAuthToken } from './workspaceApi';

function companionFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const token = getAuthToken();
  const headers: Record<string, string> = {
    ...((init.headers as Record<string, string> | undefined) ?? {}),
  };
  if (token && !headers.Authorization && !headers.authorization) {
    headers.Authorization = `Bearer ${token}`;
  }
  return fetch(url, { ...init, headers });
}

export type CompanionLanguage = 'en-IN' | 'en-US' | 'ta-IN' | 'ta-Latn' | 'hi-IN';
export type RiskLevel = 'low' | 'medium' | 'high';

export type DesktopSessionState =
  | 'disconnected'
  | 'connecting'
  | 'permission_required'
  | 'connected'
  | 'screen_sharing_active'
  | 'processing'
  | 'executing_action'
  | 'paused'
  | 'stopped'
  | 'error';

export type TaskState =
  | 'IDLE'
  | 'UNDERSTANDING'
  | 'PLANNING'
  | 'AWAITING_APPROVAL'
  | 'EXECUTING'
  | 'VERIFYING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export type TargetTier =
  | 'accessibility_tree'
  | 'app_semantic'
  | 'ocr_visual'
  | 'coordinate_fallback'
  | 'none';

export interface DesktopSessionSnapshot {
  state: DesktopSessionState;
  canSeeScreen: boolean;
  canControlDesktop: boolean;
  screenPermissionGranted: boolean;
  geminiVisionAuthorized: boolean;
  captureIntervalSec: number;
  captureMode: 'full' | 'window';
  frameFresh: boolean;
  frameAgeMs: number | null;
  frameMaxAgeMs: number;
  processedFrames: number;
  skippedIdenticalFrames: number;
  pausedReason: string | null;
  lastError: string | null;
  updatedAt: number;
}

export interface SemanticTargetMatch {
  found: boolean;
  query: string;
  description: string;
  tier: TargetTier;
  confidence: number;
  x?: number;
  y?: number;
  intendedAction: string;
  safe: boolean;
  requiresApproval: boolean;
  needsClarification: boolean;
  clarificationPrompt?: string;
  candidates: Array<{ label: string; tier: TargetTier; confidence: number }>;
}

export interface LiveTaskStep {
  id: string;
  title: string;
  tool: string;
  args: Record<string, unknown>;
  riskLevel: RiskLevel;
  verification: string;
  requiresFreshScreen: boolean;
  requiresApproval: boolean;
  status: 'pending' | 'awaiting_approval' | 'executing' | 'verifying' | 'completed' | 'failed' | 'cancelled';
  verificationResult?: string;
  approvalId?: string;
  error?: string;
}

export interface LiveTaskSnapshot {
  id: string | null;
  request: string;
  state: TaskState;
  source: 'gemini' | 'deterministic' | 'idle';
  currentStepIndex: number;
  steps: LiveTaskStep[];
  activeTarget: SemanticTargetMatch | null;
  screenAwarenessNote: string;
  verificationStatus: string;
  error: string | null;
  recoverySuggestion: string | null;
  startedAt: number | null;
  updatedAt: number;
}

export interface AllowlistedToolInfo {
  name: string;
  label: string;
  description: string;
  riskLevel: RiskLevel;
  category: string;
  requiresLocalAgent: boolean;
  reversible: boolean;
  timeoutMs?: number;
}

export interface CompanionStatus {
  mode: 'hybrid' | 'browser-only' | 'offline-ollama';
  activeProvider?: string;
  interruptGeneration: number;
  activeStreams: number;
  pendingApprovals: number;
  session?: DesktopSessionSnapshot;
  task?: LiveTaskSnapshot;
  gemini: {
    configured: boolean;
    textModel: string;
    visionModel: string;
    transcribeModel: string;
    ttsModel: string;
  };
  nvidia?: {
    configured: boolean;
    activeKeySlot: string;
    defaultModel: string;
    primaryConfigured?: boolean;
    secondaryConfigured?: boolean;
  };
  ollama: {
    reachable: boolean;
    baseUrl: string;
    configuredModel: string;
    models: string[];
    error?: string;
  };
  localAgent: {
    configured: boolean;
    connected: boolean;
    url: string | null;
    platform: string | null;
    desktopSession: string | null;
    capabilities: Record<string, unknown> | null;
    error?: string;
  };
  allowlistedTools: AllowlistedToolInfo[];
}

export interface CapabilityMatrixRow {
  capability: string;
  browserOnly: string;
  withLocalAgent: string;
  offlineOllama: string;
  status: 'ready' | 'partial' | 'requires_local_agent' | 'needs_config';
}

export interface ScreenControlHighlight {
  label: string;
  description: string;
  x?: number;
  y?: number;
  riskLevel?: RiskLevel;
}

export interface ScreenAnalysisResult {
  summary: string;
  visibleApp: string;
  errorsDetected: string[];
  controls: ScreenControlHighlight[];
  suggestedActions: string[];
  source: 'gemini' | 'unavailable';
  warning?: string;
}

export interface PlannedStep {
  id: string;
  title: string;
  tool: string;
  args: Record<string, unknown>;
  riskLevel: RiskLevel;
  verification: string;
  requiresApproval: boolean;
  validationError?: string;
}

export interface CompanionTaskPlan {
  goal: string;
  summary: string;
  steps: PlannedStep[];
  source: 'gemini' | 'fallback';
  warning?: string;
}

export interface ApprovalRecord {
  id: string;
  tool: string;
  label: string;
  args: Record<string, unknown>;
  riskLevel: RiskLevel;
  summary: string;
  actionHash: string;
  generation: number;
  createdAt: number;
  expiresAt: number;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'expired';
  consumed: boolean;
  reason?: string;
}

export interface CompanionActivityEntry {
  id: string;
  ts: number;
  kind: 'chat' | 'vision' | 'tool' | 'approval' | 'stop' | 'bridge' | 'reader' | 'task' | 'session';
  summary: string;
  status: 'ok' | 'pending' | 'blocked' | 'cancelled' | 'error';
  riskLevel?: RiskLevel;
}

export interface ReadableSection {
  heading: string;
  text: string;
  sentences: string[];
}

export async function fetchCompanionStatus(): Promise<CompanionStatus> {
  const res = await companionFetch('/v1/companion/status');
  if (!res.ok) throw new Error(`Status request failed (${res.status})`);
  return res.json();
}

export async function fetchCapabilityMatrix(): Promise<{ matrix: CapabilityMatrixRow[] }> {
  const res = await companionFetch('/v1/companion/capabilities');
  if (!res.ok) throw new Error(`Capabilities request failed (${res.status})`);
  return res.json();
}

export async function fetchCompanionApprovals(): Promise<{ approvals: ApprovalRecord[] }> {
  const res = await companionFetch('/v1/companion/approvals');
  if (!res.ok) throw new Error(`Approvals request failed (${res.status})`);
  return res.json();
}

export async function fetchCompanionHistory(): Promise<{ history: CompanionActivityEntry[] }> {
  const res = await companionFetch('/v1/companion/history');
  if (!res.ok) throw new Error(`History request failed (${res.status})`);
  return res.json();
}

export async function clearCompanionHistory(): Promise<void> {
  await companionFetch('/v1/companion/history', { method: 'DELETE' });
}

export async function updateDesktopSession(payload: {
  action:
    | 'request_permission'
    | 'grant_permission'
    | 'deny_permission'
    | 'set_gemini_vision'
    | 'set_capture_interval'
    | 'pause'
    | 'manual_takeover'
    | 'resume'
    | 'end_session';
  authorized?: boolean;
  geminiVisionAuthorized?: boolean;
  seconds?: number;
  reason?: string;
}): Promise<{ ok: boolean; session: DesktopSessionSnapshot; task: LiveTaskSnapshot }> {
  const res = await companionFetch('/v1/companion/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res.json();
}

export async function ingestVisualFrame(payload: {
  imageDataUrl?: string;
  ocrText?: string;
  mode?: 'full' | 'window';
  source?: 'browser' | 'local_agent';
  authorizeNow?: boolean;
  geminiVisionAuthorized?: boolean;
}): Promise<{
  ok: boolean;
  changed?: boolean;
  skipped?: boolean;
  session?: DesktopSessionSnapshot;
  error?: string;
}> {
  const res = await companionFetch('/v1/companion/context/frame', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res.json();
}

export async function releaseVisualFrame(): Promise<void> {
  await companionFetch('/v1/companion/context/frame', { method: 'DELETE' });
}

export async function findSemanticElement(payload: {
  query: string;
  role?: string;
  intendedAction?: string;
  requireFresh?: boolean;
}): Promise<{ ok: boolean; frameFresh?: boolean; staleFrame?: boolean; target?: SemanticTargetMatch; error?: string }> {
  const res = await companionFetch('/v1/companion/elements/find', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res.json();
}

export async function runLiveTask(payload: {
  request: string;
  language: CompanionLanguage;
}): Promise<{
  ok: boolean;
  task: LiveTaskSnapshot;
  session: DesktopSessionSnapshot;
  approvals: ApprovalRecord[];
  error?: string;
}> {
  const res = await companionFetch('/v1/companion/tasks/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res.json();
}

export async function cancelLiveTask(reason = 'Task cancelled by user.'): Promise<{
  ok: boolean;
  task: LiveTaskSnapshot;
  session: DesktopSessionSnapshot;
}> {
  const res = await companionFetch('/v1/companion/tasks/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason }),
  });
  return res.json();
}

export async function triggerCompanionStop(reason = 'User pressed Stop'): Promise<{
  ok: boolean;
  generation: number;
  abortedStreams: number;
  cancelledApprovals: number;
  agentNotified: boolean;
  session?: DesktopSessionSnapshot;
  task?: LiveTaskSnapshot;
}> {
  const res = await companionFetch('/v1/companion/stop', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason }),
  });
  if (!res.ok) throw new Error(`Stop request failed (${res.status})`);
  return res.json();
}

export async function connectLocalAgent(url: string, token: string): Promise<{
  ok: boolean;
  connected?: boolean;
  url?: string;
  desktopSession?: string;
  error?: string;
}> {
  const res = await companionFetch('/v1/companion/agent/connect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, token }),
  });
  return res.json();
}

export async function disconnectLocalAgent(): Promise<void> {
  await companionFetch('/v1/companion/agent/disconnect', { method: 'POST' });
}

export async function analyzeCompanionScreen(payload: {
  imageDataUrl?: string;
  ocrText?: string;
  accessibilitySummary?: string;
  prompt?: string;
  language: CompanionLanguage;
  authorized: boolean;
}): Promise<ScreenAnalysisResult> {
  const res = await companionFetch('/v1/companion/vision/analyze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Screen analysis failed' }));
    throw new Error(err.error || 'Screen analysis failed');
  }
  return res.json();
}

export async function planCompanionGoal(payload: {
  request: string;
  screenSummary?: string;
  language: CompanionLanguage;
}): Promise<CompanionTaskPlan> {
  const res = await companionFetch('/v1/companion/plan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Task planning failed' }));
    throw new Error(err.error || 'Task planning failed');
  }
  return res.json();
}

export async function executeCompanionTool(payload: {
  tool: string;
  args: Record<string, unknown>;
  summary?: string;
  autoApproveMedium?: boolean;
  requireFreshScreen?: boolean;
}): Promise<{
  ok: boolean;
  status: string;
  executed: boolean;
  verified?: boolean;
  needsClarification?: boolean;
  detail?: string;
  error?: string;
  approval?: ApprovalRecord;
  result?: Record<string, unknown>;
}> {
  const res = await companionFetch('/v1/companion/tools/execute', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res.json();
}

export type ExecutionStage =
  | 'command_received'
  | 'command_understood'
  | 'connecting_to_desktop'
  | 'executing_action'
  | 'verifying_result'
  | 'completed'
  | 'failed'
  | 'permission_required'
  | 'local_agent_disconnected';

export interface VoiceCommandStageEvent {
  stage: ExecutionStage;
  label: string;
  detail?: string;
  tool?: string;
  ts: number;
}

export interface VoiceCommandExecutionReport {
  matched: boolean;
  ok: boolean;
  executed: boolean;
  verified: boolean;
  finalStage: ExecutionStage;
  stages: VoiceCommandStageEvent[];
  reply: string;
  tool?: string;
  args?: Record<string, unknown>;
  result?: Record<string, unknown>;
  approvalId?: string;
  error?: string;
  session?: DesktopSessionSnapshot;
  approvals?: ApprovalRecord[];
  task_id?: string | null;
  routing_target?: string;
  unified?: UnifiedVoiceResponse;
}

export interface UnifiedVoiceContext {
  conversationId: string;
  userId: string;
  currentTaskId: string | null;
  activeUaeExecution: {
    taskId: string;
    status: string;
    progress: number;
    currentStepLabel: string | null;
  } | null;
  pendingApproval: {
    source: 'uae' | 'desktop';
    taskId?: string;
    approvalId: string;
    toolId: string;
    scope: string;
    reason: string;
  } | null;
  lastFailure: {
    taskId: string;
    category: string;
    summary: string;
    ts: number;
  } | null;
  lastRecoveryResult: {
    taskId: string;
    outcome: string;
    detail: string;
    ts: number;
  } | null;
  currentApplicationContext: string | null;
  interactionMode: 'voice' | 'text' | 'companion' | 'skydive';
  languagePreference: 'en-IN' | 'ta-IN' | 'ta-Latn';
  updatedAt: number;
}

export interface UnifiedVoiceResponse {
  ok: boolean;
  recognized_text: string;
  detected_language: 'en-IN' | 'ta-IN' | 'ta-Latn';
  detected_intent: string;
  routing_target: 'conversation' | 'uae' | 'desktop' | 'reliability' | 'approval' | 'interrupt' | 'clarification';
  task_id: string | null;
  execution_status: string;
  permission_status: 'allowed' | 'not_required' | 'approval_required' | 'approved' | 'rejected' | 'denied';
  verification_status: 'verified' | 'failed' | 'unverified' | 'pending' | 'not_applicable';
  spoken_response: string;
  conversationId: string;
  context: UnifiedVoiceContext;
  stop_speech?: boolean;
  duplicate?: boolean;
  suppressedReason?: string;
  plan?: Array<{ id: string; toolId: string; label: string; status: string; progress?: number }>;
  pendingApprovals?: Array<{ id: string; taskId: string; stepId: string; toolId: string; scope: string; reason: string; status: string }>;
  provider?: string;
}

export async function sendUnifiedVoiceTurn(
  payload: {
    transcript: string;
    conversationId?: string;
    interactionMode?: 'voice' | 'text' | 'companion' | 'skydive';
    language?: CompanionLanguage;
  },
  signal?: AbortSignal,
): Promise<UnifiedVoiceResponse> {
  const res = await companionFetch('/v1/voice/turn', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) {
    throw new Error(`Unified voice turn failed (${res.status})`);
  }
  return res.json();
}

export async function fetchUnifiedVoiceContext(conversationId?: string): Promise<UnifiedVoiceContext> {
  const qs = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : '';
  const res = await companionFetch(`/v1/voice/context${qs}`);
  if (!res.ok) throw new Error(`Voice context fetch failed (${res.status})`);
  const data = (await res.json()) as { context: UnifiedVoiceContext };
  return data.context;
}

export async function interruptUnifiedVoice(reason = 'User interrupted task'): Promise<{ ok: boolean; stoppedTasks: number }> {
  const res = await companionFetch('/v1/voice/interrupt', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason }),
  });
  if (!res.ok) throw new Error(`Voice interrupt failed (${res.status})`);
  return res.json();
}

export async function emergencyStopUnifiedVoice(reason = 'Emergency stop'): Promise<{ ok: boolean; stoppedTasks: number; cancelledJobs: number }> {
  const res = await companionFetch('/v1/voice/stop-all', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason }),
  });
  if (!res.ok) throw new Error(`Emergency voice stop failed (${res.status})`);
  return res.json();
}

export async function decideUaeVoiceApproval(
  taskId: string,
  approvalId: string,
  decision: 'approve' | 'reject',
): Promise<{ ok: boolean; task?: { taskId: string; status: string; summary: string } }> {
  const res = await companionFetch(`/v1/uae/tasks/${encodeURIComponent(taskId)}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ approvalId, decision }),
  });
  return res.json();
}

export async function executeCompanionVoiceCommand(
  command: string,
  signal?: AbortSignal,
  options?: { conversationId?: string; language?: CompanionLanguage },
): Promise<VoiceCommandExecutionReport> {
  const res = await companionFetch('/v1/companion/voice-command', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      command,
      ...(options?.conversationId ? { conversationId: options.conversationId } : {}),
      ...(options?.language ? { language: options.language } : {}),
    }),
    signal,
  });
  if (!res.ok) {
    throw new Error(`Voice command execution request failed (${res.status})`);
  }
  return res.json();
}

export async function decideCompanionApproval(
  id: string,
  decision: 'approve' | 'reject',
  actionHash: string,
): Promise<{
  ok: boolean;
  status?: string;
  executed?: boolean;
  detail?: string;
  error?: string;
  approval?: ApprovalRecord;
  task?: LiveTaskSnapshot;
  session?: DesktopSessionSnapshot;
  result?: Record<string, unknown>;
}> {
  const res = await companionFetch(`/v1/companion/approvals/${encodeURIComponent(id)}/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision, actionHash }),
  });
  return res.json();
}

export async function prepareReadAloud(text: string): Promise<{
  sections: ReadableSection[];
  totalSections: number;
  totalSentences: number;
}> {
  const res = await companionFetch('/v1/companion/read-aloud', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error('Could not prepare readable sections.');
  return res.json();
}

export async function synthesizeCompanionTts(payload: {
  text: string;
  language: CompanionLanguage;
  voice?: string;
}): Promise<{ audioBase64: string; mimeType: string; voice: string } | null> {
  const res = await companionFetch('/v1/companion/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) return null;
  return res.json();
}

export async function* streamCompanionChat(
  payload: {
    messages: Array<{ role: 'user' | 'assistant'; content: string }>;
    language: CompanionLanguage;
    provider: 'auto' | 'gemini' | 'ollama';
    conversationId?: string;
    screenFrameDataUrl?: string;
    ocrText?: string;
    accessibilitySummary?: string;
    screenReaderMode?: boolean;
    geminiVisionAuthorized?: boolean;
  },
  signal: AbortSignal,
): AsyncGenerator<{
  delta?: string;
  done?: boolean;
  provider?: string;
  error?: string;
  interrupted?: boolean;
  uaeHandoff?: boolean;
  unified?: UnifiedVoiceResponse;
}> {
  const res = await companionFetch('/v1/companion/chat/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok || !res.body) {
    throw new Error(`Companion chat stream failed (${res.status})`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const raw = line.slice(6).trim();
        if (!raw || raw === '[DONE]') return;
        try {
          const parsed = JSON.parse(raw) as {
            delta?: string;
            done?: boolean;
            provider?: string;
            error?: string;
            interrupted?: boolean;
            uaeHandoff?: boolean;
            unified?: UnifiedVoiceResponse;
          };
          yield parsed;
        } catch {
          // Ignore malformed SSE fragment
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

